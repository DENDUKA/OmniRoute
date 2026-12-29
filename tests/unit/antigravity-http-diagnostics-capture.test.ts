import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-http-diag-capture-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-http-diagnostics-capture-test-key-0001";

const core = await import("../../src/lib/db/core.ts");
const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const diagnosticsStorage =
  await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const capture = await import("../../open-sse/utils/antigravityHttpDiagnostics.ts");
const { runWithCapture, createPreparedRequestLogger } =
  await import("../../open-sse/utils/providerRequestLogging.ts");
const { resolveNoLogEnabled } = await import("../../open-sse/handlers/chatCore/headers.ts");
const { refreshGoogleToken } =
  await import("../../open-sse/services/tokenRefresh/providers/google.ts");
const { ensureAntigravityProjectAssigned, clearAntigravityProjectCache } =
  await import("../../open-sse/services/antigravityProjectBootstrap.ts");
const { getAntigravityUsage } = await import("../../open-sse/services/usage/antigravity.ts");
const { fetchAntigravityUserQuotaSummaryCached: fetchQuotaSummary } =
  await import("../../open-sse/services/usage/antigravityWeeklyQuota.ts");
const { getOAuthTestFetcher } =
  await import("../../src/app/api/providers/[id]/test/oauthTestConfig.ts");
const { ANTIGRAVITY_GO_TLS_FLAG, createAntigravityCliFetch } =
  await import("../../open-sse/utils/antigravityGoFetch.ts");
const { AntigravityGoBridgeError } = await import("../../open-sse/utils/antigravityGoTlsClient.ts");
const { setAntigravityCreditsMode } = await import("../../open-sse/services/antigravityCredits.ts");
const { clearAntigravityVersionCaches, seedAntigravityIdeVersionCache } =
  await import("../../open-sse/services/antigravityVersion.ts");
const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.ts");
const { translateRequest } = await import("../../open-sse/translator/index.ts");
const { FORMATS } = await import("../../open-sse/translator/formats.ts");

const DEFAULTS = db.DEFAULT_ANTIGRAVITY_HTTP_LIMITS;

test.after(() => {
  setAntigravityCreditsMode(null);
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function resetDiagnostics() {
  setAntigravityCreditsMode(null);
  clearAntigravityProjectCache();
  clearAntigravityVersionCaches();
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

function listAll(filters: Parameters<typeof db.listAntigravityHttpAttempts>[0] = {}) {
  return db.listAntigravityHttpAttempts(filters, { limit: 200, offset: 0 }).data;
}

function detailFor(id: string) {
  const record = db.getAntigravityHttpAttempt(id);
  assert.ok(record, `record ${id} must exist`);
  return record;
}

function sseResponse(chunks: string[], headers: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", ...headers },
  });
}

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function decodeBody(body: unknown): string {
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return "";
}

async function withGoTlsFlag(enabled: boolean, fn: () => Promise<void>) {
  const store = globalThis as Record<symbol, unknown>;
  const key = Symbol.for("omniroute.featureFlagResolver");
  const previous = store[key];
  store[key] = (flag: string) => (flag === ANTIGRAVITY_GO_TLS_FLAG ? enabled : false);
  try {
    await fn();
  } finally {
    if (previous === undefined) delete store[key];
    else store[key] = previous;
  }
}

test("disabled diagnostics leave the transport untouched and store nothing", async () => {
  resetDiagnostics();
  let calls = 0;
  const original = new Response("plain", {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  const fakeFetch = async () => {
    calls++;
    return original;
  };
  const wrapped = capture.ensureAntigravityDiagnosticFetch(fakeFetch, {
    transport: "node_fetch",
    provider: "antigravity",
  });
  const response = await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-disabled",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-disabled",
      model: "model-disabled",
      background: false,
      noLog: false,
    },
    () =>
      wrapped("https://example.invalid/v1internal:streamGenerateContent?alt=sse", {
        method: "POST",
        headers: { Authorization: "Bearer __DISABLED_SECRET__" },
        body: JSON.stringify({ prompt: "__DISABLED_BODY__" }),
      })
  );

  assert.equal(calls, 1);
  assert.equal(response, original);
  assert.equal(await response.text(), "plain");
  assert.equal(listAll().length, 0);
  assert.equal(db.getAntigravityHttpDiagnosticsStatus().active, false);
});

test("successful generation stores unmasked request/response and timed SSE fragments", async () => {
  resetDiagnostics();
  enable();
  const sseChunks = [
    'data: {"candidates":[{"content":{"parts":[{"text":"hel"}]}}]}\n\n',
    'data: {"candidates":[{"content":{"parts":[{"text":"lo"}]}}]}\n\n',
    "data: [DONE]\n\n",
  ];
  const requestSecret = "Bearer __FAKE_GENERATION_ACCESS_TOKEN__";
  const bodySecret = "__FAKE_USER_PROMPT_AND_COOKIE__";
  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.method, "POST");
    assert.equal(decodeBody(init?.body).includes(bodySecret), true);
    return sseResponse(sseChunks, {
      "x-request-id": "fake-request-id-1",
      "set-cookie": "fake-cookie=__FAKE_RESPONSE_COOKIE__",
    });
  };

  const requestBody = JSON.stringify({
    model: "gemini-test",
    request: { contents: [{ role: "user", parts: [{ text: bodySecret }] }] },
  });
  let consumed = "";
  await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-generation-1",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-generation-1",
      model: "gemini-test",
      background: false,
      noLog: false,
    },
    async () => {
      const response = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        {
          method: "POST",
          headers: {
            Authorization: requestSecret,
            "X-Fake-Header": "__FAKE_HEADER_VALUE__",
          },
          body: requestBody,
        },
        { transport: "node_fetch" }
      );
      consumed = await response.text();
    }
  );

  assert.equal(consumed, sseChunks.join(""));
  const summaries = listAll();
  assert.equal(summaries.length, 1);
  const record = detailFor(summaries[0].id);
  assert.equal(record.logicalId, "logical-generation-1");
  assert.equal(record.attemptNumber, 1);
  assert.equal(record.operation, "generate");
  assert.equal(record.provider, "antigravity");
  assert.equal(record.connectionId, "conn-generation-1");
  assert.equal(record.model, "gemini-test");
  assert.equal(record.background, false);
  assert.equal(record.retryReason, null);
  assert.equal(record.method, "POST");
  assert.equal(
    record.url,
    "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse"
  );
  assert.equal(record.requestHeaders?.authorization, requestSecret);
  assert.equal(record.requestHeaders?.["x-fake-header"], "__FAKE_HEADER_VALUE__");
  assert.equal(record.requestBody, requestBody);
  assert.equal(record.requestBytes, Buffer.byteLength(requestBody));
  assert.equal(record.status, 200);
  assert.equal(record.responseHeaders?.["x-request-id"], "fake-request-id-1");
  assert.equal(record.responseHeaders?.["set-cookie"], "fake-cookie=__FAKE_RESPONSE_COOKIE__");
  assert.equal(record.responseBody, null);
  assert.equal(record.streaming, true);
  assert.equal(record.responseTruncated, false);
  assert.equal(record.responseFragments?.length, 3);
  assert.deepEqual(
    record.responseFragments?.map((fragment) => fragment.data),
    sseChunks
  );
  assert.deepEqual(
    record.responseFragments?.map((fragment) => fragment.seq),
    [1, 2, 3]
  );
  assert.ok(record.responseFragments?.every((fragment) => fragment.atMs >= 0));
  assert.equal(record.state, "complete");
  assert.equal(record.outcome, "success");
  assert.equal(record.observationPoint, "application_before_transport");
  assert.equal(record.transport, "node_fetch");
  assert.equal(record.noLog, false);
  assert.ok(record.durationMs !== null && record.durationMs >= 0);
  assert.ok(record.endedAt !== null);
});

test("the actual Antigravity executor generation send is journaled inside the logical request", async () => {
  resetDiagnostics();
  enable();
  seedAntigravityIdeVersionCache("2.1.1");
  const originalFetch = globalThis.fetch;
  const model = "gemini-2.5-flash";
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"from-executor"}]},"finishReason":"STOP"}]}}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  }) as typeof fetch;
  try {
    const credentials = {
      accessToken: "__FAKE_EXECUTOR_ACCESS_TOKEN__",
      projectId: "project-executor-1",
      connectionId: "conn-executor-1",
    };
    const body = translateRequest(
      FORMATS.OPENAI,
      FORMATS.ANTIGRAVITY,
      model,
      { messages: [{ role: "user", content: "executor probe" }] },
      true,
      credentials,
      "antigravity"
    );
    await capture.runWithAntigravityDiagnosticContext(
      {
        logicalId: "logical-executor-1",
        operation: "generate",
        provider: "antigravity",
        connectionId: "conn-executor-1",
        model,
        background: false,
        noLog: false,
      },
      async () => {
        const result = await new AntigravityExecutor().execute({
          model,
          body,
          stream: true,
          credentials,
          log: { debug() {}, warn() {} },
        });
        assert.equal(result.response.status, 200);
        const text = await result.response.text();
        assert.match(text, /from-executor/);
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
    clearAntigravityVersionCaches();
  }
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1internal:streamGenerateContent\?alt=sse$/);
  const records = listAll({ logicalId: "logical-executor-1" });
  assert.equal(records.length, 1);
  const record = detailFor(records[0].id);
  assert.equal(record.operation, "generate");
  assert.equal(record.provider, "antigravity");
  assert.equal(record.connectionId, "conn-executor-1");
  assert.equal(record.model, model);
  assert.equal(record.background, false);
  assert.equal(record.requestHeaders?.authorization, "Bearer __FAKE_EXECUTOR_ACCESS_TOKEN__");
  assert.equal(record.requestBody?.includes("project-executor-1"), true);
  assert.equal(record.requestBody?.includes("executor probe"), true);
  assert.equal(record.status, 200);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "complete");
  assert.equal(record.streaming, true);
  assert.ok((record.responseFragments?.length ?? 0) > 0);
  assert.match(
    record.responseFragments?.map((fragment) => fragment.data).join("") ?? "",
    /from-executor/
  );
});

test("non-streaming JSON responses store the full response body", async () => {
  resetDiagnostics();
  enable();
  const responseBody = JSON.stringify({ ok: true, echo: "__FAKE_JSON_SECRET__" });
  const fakeFetch = async () =>
    new Response(responseBody, {
      status: 200,
      headers: { "Content-Type": "application/json", "X-Trace": "trace-1" },
    });
  await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-json",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-json",
      model: "model-json",
      background: false,
      noLog: false,
    },
    async () => {
      const response = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:generateContent",
        { method: "POST", headers: { Authorization: "Bearer __JSON_TOKEN__" }, body: "{}" },
        { transport: "node_fetch" }
      );
      assert.equal(await response.text(), responseBody);
    }
  );
  const [summary] = listAll();
  const record = detailFor(summary.id);
  assert.equal(record.responseBody, responseBody);
  assert.equal(record.responseFragments, null);
  assert.equal(record.streaming, false);
  assert.equal(record.responseHeaders?.["x-trace"], "trace-1");
  assert.equal(record.state, "complete");
  assert.equal(record.responseTruncated, false);
});

test("retries and endpoint fallback keep separate physical attempts under one logical request", async () => {
  resetDiagnostics();
  enable();
  const seenBodies: string[] = [];
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = decodeBody(init?.body);
    seenBodies.push(body);
    if (url.includes("endpoint-a")) {
      return jsonResponse({ error: { message: "rate limited", echo: "__FAKE_429_BODY__" } }, 429);
    }
    return jsonResponse({ ok: true, bodyEcho: body.length }, 200);
  };

  const firstBody = JSON.stringify({ model: "m", request: { n: 1 }, retry: "a" });
  const secondBody = JSON.stringify({ model: "m", request: { n: 2 }, retry: "b" });
  await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-retry-1",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-retry",
      model: "m",
      background: false,
      noLog: false,
    },
    async () => {
      const first = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:streamGenerateContent?endpoint-a",
        { method: "POST", body: firstBody },
        { transport: "node_fetch" }
      );
      await first.text();
      const second = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:streamGenerateContent?endpoint-b",
        { method: "POST", body: secondBody },
        { transport: "node_fetch" }
      );
      await second.text();
    }
  );

  assert.deepEqual(seenBodies, [firstBody, secondBody]);
  const summaries = listAll({ logicalId: "logical-retry-1" });
  assert.equal(summaries.length, 2);
  const [attempt2, attempt1] = summaries; // default order: newest started_at first
  assert.notEqual(attempt1.id, attempt2.id);
  assert.notEqual(attempt1.attemptId, attempt2.attemptId);
  assert.equal(attempt1.attemptNumber, 1);
  assert.equal(attempt2.attemptNumber, 2);
  assert.equal(attempt1.status, 429);
  assert.equal(attempt1.outcome, "http_error");
  assert.equal(attempt1.retryReason, null);
  assert.equal(attempt2.status, 200);
  assert.equal(attempt2.outcome, "success");
  assert.equal(attempt2.retryReason, "endpoint_fallback");
  assert.equal(detailFor(attempt1.id).requestBody, firstBody);
  assert.equal(detailFor(attempt2.id).requestBody, secondBody);
  assert.match(detailFor(attempt1.id).url ?? "", /endpoint-a/);
  assert.match(detailFor(attempt2.id).url ?? "", /endpoint-b/);
  assert.equal(detailFor(attempt1.id).responseBody?.includes("__FAKE_429_BODY__"), true);
});

test("network error, timeout and cancellation are recorded without changing the thrown error", async () => {
  resetDiagnostics();
  enable();
  const networkError = Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" });
  await assert.rejects(
    capture.runWithAntigravityDiagnosticContext(
      {
        logicalId: "logical-net",
        operation: "generate",
        provider: "antigravity",
        connectionId: "conn-net",
        background: false,
        noLog: false,
      },
      () =>
        capture.sendWithAntigravityDiagnostics(
          async () => {
            throw networkError;
          },
          "https://example.invalid/v1internal:streamGenerateContent",
          { method: "POST", body: "{}" },
          { transport: "node_fetch" }
        )
    ),
    (error) => error === networkError
  );
  const network = detailFor(listAll({ logicalId: "logical-net" })[0].id);
  assert.equal(network.outcome, "transport_error");
  assert.equal(network.error?.kind, "transport_error");
  assert.equal(network.error?.code, "ECONNRESET");
  assert.equal(network.status, null);
  assert.equal(network.state, "complete");

  const timeoutController = new AbortController();
  const timeoutReason = new DOMException("timed out", "TimeoutError");
  timeoutController.abort(timeoutReason);
  await assert.rejects(
    capture.runWithAntigravityDiagnosticContext(
      {
        logicalId: "logical-timeout",
        operation: "generate",
        provider: "antigravity",
        connectionId: "conn-timeout",
        background: false,
        noLog: false,
      },
      () =>
        capture.sendWithAntigravityDiagnostics(
          async () => {
            throw timeoutReason;
          },
          "https://example.invalid/v1internal:streamGenerateContent",
          { method: "POST", body: "{}", signal: timeoutController.signal },
          { transport: "node_fetch" }
        )
    )
  );
  const timeout = detailFor(listAll({ logicalId: "logical-timeout" })[0].id);
  assert.equal(timeout.outcome, "timeout");
  assert.equal(timeout.error?.kind, "timeout");

  const cancelController = new AbortController();
  const cancelReason = new DOMException("aborted by client", "AbortError");
  cancelController.abort(cancelReason);
  await assert.rejects(
    capture.runWithAntigravityDiagnosticContext(
      {
        logicalId: "logical-cancel",
        operation: "generate",
        provider: "antigravity",
        connectionId: "conn-cancel",
        background: false,
        noLog: false,
      },
      () =>
        capture.sendWithAntigravityDiagnostics(
          async () => {
            throw cancelReason;
          },
          "https://example.invalid/v1internal:streamGenerateContent",
          { method: "POST", body: "{}", signal: cancelController.signal },
          { transport: "node_fetch" }
        )
    )
  );
  const cancelled = detailFor(listAll({ logicalId: "logical-cancel" })[0].id);
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(cancelled.error?.kind, "cancelled");

  let cancelledUnderlying = false;
  const encoder = new TextEncoder();
  const midStreamFetch = async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"part":"one"}\n\n'));
      },
      cancel() {
        cancelledUnderlying = true;
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-mid-cancel",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-mid-cancel",
      background: false,
      noLog: false,
    },
    async () => {
      const response = await capture.sendWithAntigravityDiagnostics(
        midStreamFetch,
        "https://example.invalid/v1internal:streamGenerateContent?alt=sse",
        { method: "POST", body: "{}" },
        { transport: "node_fetch" }
      );
      const reader = response.body!.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      await reader.cancel("consumer stopped");
      reader.releaseLock();
    }
  );
  assert.equal(cancelledUnderlying, true);
  const midCancel = detailFor(listAll({ logicalId: "logical-mid-cancel" })[0].id);
  assert.equal(midCancel.outcome, "cancelled");
  assert.equal(midCancel.error?.kind, "cancelled");
  assert.equal(midCancel.state, "incomplete");
});

test("parallel requests do not mix identifiers, headers or bodies", async () => {
  resetDiagnostics();
  enable();
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const parsed = JSON.parse(decodeBody(init?.body)) as { secret: string };
    await new Promise((resolve) => setTimeout(resolve, url.includes("first") ? 20 : 5));
    const headers = new Headers(init?.headers);
    return jsonResponse({ url, secret: parsed.secret, auth: headers.get("authorization") }, 200, {
      "X-Which": url.includes("first") ? "first" : "second",
    });
  };

  const runOne = (
    logicalId: string,
    connectionId: string,
    model: string,
    secret: string,
    delay: boolean
  ) =>
    capture.runWithAntigravityDiagnosticContext(
      {
        logicalId,
        operation: "generate",
        provider: "antigravity",
        connectionId,
        model,
        background: false,
        noLog: false,
      },
      async () => {
        const response = await capture.sendWithAntigravityDiagnostics(
          fakeFetch,
          `https://example.invalid/${delay ? "first" : "second"}`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${secret}` },
            body: JSON.stringify({ secret }),
          },
          { transport: "node_fetch" }
        );
        assert.equal((await response.json()).secret, secret);
      }
    );

  await Promise.all([
    runOne("logical-parallel-a", "conn-a", "model-a", "__PARALLEL_A_SECRET__", true),
    runOne("logical-parallel-b", "conn-b", "model-b", "__PARALLEL_B_SECRET__", false),
  ]);

  const a = detailFor(listAll({ logicalId: "logical-parallel-a" })[0].id);
  const b = detailFor(listAll({ logicalId: "logical-parallel-b" })[0].id);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.attemptId, b.attemptId);
  assert.equal(a.connectionId, "conn-a");
  assert.equal(b.connectionId, "conn-b");
  assert.equal(a.model, "model-a");
  assert.equal(b.model, "model-b");
  assert.equal(a.requestHeaders?.authorization, "Bearer __PARALLEL_A_SECRET__");
  assert.equal(b.requestHeaders?.authorization, "Bearer __PARALLEL_B_SECRET__");
  assert.equal(a.requestBody?.includes("__PARALLEL_A_SECRET__"), true);
  assert.equal(a.requestBody?.includes("__PARALLEL_B_SECRET__"), false);
  assert.equal(b.requestBody?.includes("__PARALLEL_B_SECRET__"), true);
  assert.equal(b.requestBody?.includes("__PARALLEL_A_SECRET__"), false);
  assert.equal(a.responseHeaders?.["x-which"], "first");
  assert.equal(b.responseHeaders?.["x-which"], "second");
  assert.equal(a.responseBody?.includes("__PARALLEL_A_SECRET__"), true);
  assert.equal(a.responseBody?.includes("__PARALLEL_B_SECRET__"), false);
});

test("noLog by API key and x-omniroute-no-log stores only a skipped metadata shell", async () => {
  resetDiagnostics();
  enable();
  assert.equal(resolveNoLogEnabled({ noLog: true }, {}), true);
  assert.equal(resolveNoLogEnabled(null, { "x-omniroute-no-log": "true" }), true);
  assert.equal(resolveNoLogEnabled({ noLog: false }, { "x-omniroute-no-log": "1" }), true);
  assert.equal(resolveNoLogEnabled({ noLog: false }, { "x-omniroute-no-log": "0" }), false);

  const secret = "__FAKE_NO_LOG_SECRET_VALUE__";
  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(decodeBody(init?.body).includes(secret), true);
    return jsonResponse({ echoed: secret }, 200, { "X-Secret-Echo": secret });
  };

  // API-key noLog through the chatCore capture (no explicit diagnostics noLog flag needed).
  const apiCapture = createPreparedRequestLogger(
    { logTargetRequest() {} },
    { id: "no-log-api", model: "model", provider: "antigravity", connectionId: "conn-nolog" },
    true,
    {
      logicalId: "logical-nolog-api",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-nolog",
      model: "model",
      background: false,
      noLog: true,
    }
  );
  await runWithCapture(apiCapture, async () => {
    const wrapped = capture.ensureAntigravityDiagnosticFetch(fakeFetch, {
      transport: "node_fetch",
      provider: "antigravity",
    });
    const response = await wrapped("https://example.invalid/v1internal:streamGenerateContent", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ prompt: secret }),
    });
    assert.equal((await response.json()).echoed, secret);
  });

  // Header x-omniroute-no-log resolved to the same capture policy.
  const headerNoLog = resolveNoLogEnabled(null, { "x-omniroute-no-log": "true" });
  const headerCapture = createPreparedRequestLogger(
    { logTargetRequest() {} },
    { id: "no-log-header", model: "model", provider: "antigravity", connectionId: "conn-nolog" },
    headerNoLog,
    {
      logicalId: "logical-nolog-header",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-nolog",
      model: "model",
      background: false,
      noLog: headerNoLog,
    }
  );
  await runWithCapture(headerCapture, async () => {
    const wrapped = capture.ensureAntigravityDiagnosticFetch(fakeFetch, {
      transport: "node_fetch",
      provider: "antigravity",
    });
    const response = await wrapped("https://example.invalid/v1internal:streamGenerateContent", {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ prompt: secret }),
    });
    await response.text();
  });

  const records = listAll({ connectionIds: ["conn-nolog"] });
  assert.equal(records.length, 2);
  for (const summary of records) {
    const record = detailFor(summary.id);
    assert.equal(record.noLog, true);
    assert.equal(record.state, "skipped");
    assert.equal(record.url, null);
    assert.equal(record.requestHeaders, null);
    assert.equal(record.requestBody, null);
    assert.equal(record.responseHeaders, null);
    assert.equal(record.responseBody, null);
    assert.equal(record.responseFragments, null);
    assert.equal(record.error, null);
    assert.equal(record.requestTruncated, false);
    assert.equal(record.responseTruncated, false);
    assert.equal(JSON.stringify(record).includes(secret), false);
  }
});

test("OAuth refresh is a background operation and keeps unmasked fake OAuth fields without leaking them to logs", async () => {
  resetDiagnostics();
  enable();
  const originalFetch = globalThis.fetch;
  const refreshToken = "__FAKE_REFRESH_TOKEN_VALUE__";
  const clientSecret = "__FAKE_CLIENT_SECRET_VALUE__";
  const accessToken = "__FAKE_REFRESHED_ACCESS_TOKEN__";
  const newRefreshToken = "__FAKE_ROTATED_REFRESH_TOKEN__";
  const sentRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    sentRequests.push({
      url: String(input),
      headers,
      body: decodeBody(init?.body),
    });
    return jsonResponse({
      access_token: accessToken,
      refresh_token: newRefreshToken,
      expires_in: 3600,
      token_type: "Bearer",
    });
  }) as typeof fetch;

  const logs: string[] = [];
  const log = {
    error: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    info: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    warn: (...args: unknown[]) => logs.push(JSON.stringify(args)),
  };
  const capturedConsole: string[] = [];
  const originalConsole = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  console.log = (...args: unknown[]) => capturedConsole.push(JSON.stringify(args));
  console.warn = (...args: unknown[]) => capturedConsole.push(JSON.stringify(args));
  console.error = (...args: unknown[]) => capturedConsole.push(JSON.stringify(args));
  let result: Awaited<ReturnType<typeof refreshGoogleToken>> | undefined;
  try {
    result = await refreshGoogleToken(refreshToken, "fake-client-id", clientSecret, log, null, {
      provider: "antigravity",
      clientProfile: "ide",
      connectionId: "conn-oauth-refresh",
    });
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
  }

  assert.equal(result?.accessToken, accessToken);
  assert.equal(result?.refreshToken, newRefreshToken);
  assert.equal(sentRequests.length, 1);
  assert.equal(sentRequests[0].url, "https://oauth2.googleapis.com/token");
  assert.equal(sentRequests[0].headers["content-type"], "application/x-www-form-urlencoded");
  const oauthSummaries = listAll({ operations: ["oauth_refresh"] });
  assert.equal(oauthSummaries.length, 1);
  const record = detailFor(oauthSummaries[0].id);
  assert.equal(record.operation, "oauth_refresh");
  assert.equal(record.provider, "antigravity");
  assert.equal(record.connectionId, "conn-oauth-refresh");
  assert.equal(record.background, true);
  assert.equal(record.method, "POST");
  assert.equal(record.url, "https://oauth2.googleapis.com/token");
  assert.equal(record.requestHeaders?.["content-type"], "application/x-www-form-urlencoded");
  assert.equal(
    record.requestBody?.includes(`refresh_token=${refreshToken}`),
    true,
    "diagnostic mode stores the actual refresh_token value"
  );
  assert.equal(
    record.requestBody?.includes(`client_secret=${clientSecret}`),
    true,
    "diagnostic mode stores the actual client_secret value"
  );
  assert.equal(record.status, 200);
  assert.equal(record.responseBody?.includes(accessToken), true);
  assert.equal(record.responseBody?.includes(newRefreshToken), true);
  assert.equal(record.state, "complete");
  assert.equal(record.outcome, "success");
  assert.equal(record.noLog, false);

  const allLogOutput = [...logs, ...capturedConsole].join("\n");
  for (const secret of [refreshToken, clientSecret, accessToken, newRefreshToken]) {
    assert.equal(
      allLogOutput.includes(secret),
      false,
      `application logs must not contain ${secret}`
    );
  }
});

test("bootstrap loadCodeAssist and onboardUser are recorded as distinct background operations", async () => {
  resetDiagnostics();
  enable();
  clearAntigravityProjectCache();

  const seenUrls: string[] = [];
  const loadFetch = async (url: string, init?: RequestInit) => {
    seenUrls.push(url);
    assert.equal(String(init?.method), "POST");
    return jsonResponse({ cloudaicompanionProject: "project-load-1" });
  };
  const projectId = await ensureAntigravityProjectAssigned(
    "__FAKE_BOOTSTRAP_TOKEN_1__",
    loadFetch as typeof fetch,
    "ide"
  );
  assert.equal(projectId, "project-load-1");

  const loadRecords = listAll({ operations: ["load_code_assist"] });
  assert.equal(loadRecords.length, 1);
  const loadRecord = detailFor(loadRecords[0].id);
  assert.equal(loadRecord.provider, "antigravity");
  assert.equal(loadRecord.background, true);
  assert.match(loadRecord.url ?? "", /loadCodeAssist/);
  assert.equal(loadRecord.requestBody?.includes("__FAKE_BOOTSTRAP_TOKEN_1__"), false);
  assert.equal(loadRecord.requestHeaders?.authorization, "Bearer __FAKE_BOOTSTRAP_TOKEN_1__");
  assert.equal(loadRecord.responseBody?.includes("project-load-1"), true);
  assert.equal(loadRecord.state, "complete");

  clearAntigravityProjectCache();
  let onboardCalls = 0;
  const onboardFetch = async (url: string) => {
    seenUrls.push(url);
    if (url.includes("onboardUser")) {
      onboardCalls++;
      return jsonResponse({
        done: true,
        response: { cloudaicompanionProject: "project-onboard-1" },
      });
    }
    if (url.includes("loadCodeAssist")) {
      const afterOnboard = onboardCalls > 0;
      return jsonResponse(
        afterOnboard
          ? { cloudaicompanionProject: "project-onboard-1" }
          : { currentTier: { id: "free-tier" } }
      );
    }
    return jsonResponse({});
  };
  const onboardedProject = await ensureAntigravityProjectAssigned(
    "__FAKE_BOOTSTRAP_TOKEN_2__",
    onboardFetch as typeof fetch,
    "ide"
  );
  assert.equal(onboardedProject, "project-onboard-1");
  const onboardRecords = listAll({ operations: ["onboard_user"] });
  assert.equal(onboardRecords.length, 1);
  const onboardRecord = detailFor(onboardRecords[0].id);
  assert.equal(onboardRecord.background, true);
  assert.match(onboardRecord.url ?? "", /onboardUser/);
  assert.equal(onboardRecord.responseBody?.includes("project-onboard-1"), true);
  const allOnboardLogical = listAll({ logicalId: onboardRecord.logicalId });
  assert.ok(
    allOnboardLogical.some((entry) => entry.operation === "load_code_assist"),
    "the bootstrap retry after onboardUser shares the logical background request"
  );
  assert.ok(seenUrls.some((url) => url.includes("loadCodeAssist")));
});

test("catalog, quotas, credits probe and connection test record their operation types", async () => {
  resetDiagnostics();
  enable();
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("auto-updater")) {
      return jsonResponse([{ version: "9.9.9" }]);
    }
    if (url.includes("streamGenerateContent")) {
      const text =
        'data: {"remainingCredits":[{"creditType":"GOOGLE_ONE_AI","creditAmount":"42"}]}\n\n';
      return new Response(text, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (url.includes("loadCodeAssist")) {
      return jsonResponse({
        cloudaicompanionProject: "project-usage-1",
        currentTier: { id: "standard-tier" },
      });
    }
    if (url.includes("fetchAvailableModels")) {
      return jsonResponse({ models: {} });
    }
    if (url.includes("retrieveUserQuotaSummary")) {
      return jsonResponse({ groups: [] });
    }
    if (url.includes("retrieveUserQuota")) {
      return jsonResponse({ buckets: [] });
    }
    return jsonResponse({});
  }) as typeof fetch;

  try {
    setAntigravityCreditsMode("always");
    await getAntigravityUsage(
      "antigravity",
      "__FAKE_USAGE_TOKEN__",
      { projectId: "project-usage-1" },
      "project-usage-1",
      "conn-usage-1",
      { forceRefresh: true, bypassQuotaCache: true, includeWeeklySummary: true }
    );
    const quotaSummary = await fetchQuotaSummary(
      "__FAKE_QUOTA_SUMMARY_TOKEN__",
      "project-q",
      "cli",
      {
        forceRefresh: true,
        bypassQuotaCache: true,
        diagnosticConnectionId: "conn-quota-summary",
      }
    );
    assert.ok(quotaSummary !== undefined);
    const fetcher = getOAuthTestFetcher({
      provider: "antigravity",
      id: "conn-connection-test",
      providerSpecificData: { clientProfile: "ide" },
    });
    const probeResponse = await fetcher(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { Authorization: "Bearer __FAKE_PROBE_TOKEN__" },
        body: JSON.stringify({ probe: true }),
      }
    );
    await probeResponse.text();
  } finally {
    globalThis.fetch = originalFetch;
  }

  const usageRecords = listAll({ connectionIds: ["conn-usage-1"] });
  const operations = new Set(usageRecords.map((record) => record.operation));
  for (const expected of [
    "version_feed",
    "load_code_assist",
    "fetch_available_models",
    "retrieve_user_quota",
    "retrieve_user_quota_summary",
    "credits_check",
  ]) {
    assert.equal(operations.has(expected), true, `expected operation ${expected}`);
  }
  const credits = detailFor(
    usageRecords.find((record) => record.operation === "credits_check")!.id
  );
  assert.equal(credits.model, "gemini-2-flash");
  assert.equal(credits.requestBody?.includes("GOOGLE_ONE_AI"), true);
  assert.equal(credits.responseBody !== null || credits.responseFragments !== null, true);

  const quotaSummaryRecords = listAll({ connectionIds: ["conn-quota-summary"] });
  assert.equal(quotaSummaryRecords.length, 1);
  assert.equal(quotaSummaryRecords[0].operation, "retrieve_user_quota_summary");

  const connectionTestRecords = listAll({ connectionIds: ["conn-connection-test"] });
  assert.equal(connectionTestRecords.length, 1);
  const connectionTest = detailFor(connectionTestRecords[0].id);
  assert.equal(connectionTest.operation, "connection_test");
  assert.equal(connectionTest.provider, "antigravity");
  assert.equal(connectionTest.background, true);
  assert.equal(connectionTest.requestHeaders?.authorization, "Bearer __FAKE_PROBE_TOKEN__");
  assert.equal(
    connectionTest.responseBody !== null || connectionTest.responseFragments !== null,
    true
  );
  assert.ok(urls.length > 0);
});

test("both transports are covered: Go bridge, transport fallback, and direct node_fetch", async () => {
  resetDiagnostics();
  enable();
  const meta = {
    logicalId: "logical-transport",
    operation: "generate",
    provider: "antigravity",
    connectionId: "conn-transport",
    model: "model-transport",
    background: false,
    noLog: false,
  };

  const bridgeCalls: Array<{ url: string; headers: [string, string][]; body: string }> = [];
  await withGoTlsFlag(true, async () => {
    const bridge = {
      async send(
        target: { url: string; method: string; headers: [string, string][] },
        body: Uint8Array | null
      ) {
        bridgeCalls.push({
          url: target.url,
          headers: target.headers,
          body: body ? new TextDecoder().decode(body) : "",
        });
        return new Response(JSON.stringify({ ok: "bridge" }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-Transport": "go" },
        });
      },
    };
    let fallbackCalls = 0;
    const fallbackFetch = async () => {
      fallbackCalls++;
      return jsonResponse({ ok: "fallback" });
    };
    const cliFetch = createAntigravityCliFetch("cli", {
      provider: "antigravity",
      connectionId: "conn-transport",
      model: "model-transport",
      bridgeOverride: bridge,
      fallbackFetch,
    });
    await capture.runWithAntigravityDiagnosticContext(meta, async () => {
      const response = await cliFetch(
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer __GO_BRIDGE_SECRET__",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ request: "__GO_BRIDGE_BODY__" }),
        }
      );
      assert.equal(await response.text(), JSON.stringify({ ok: "bridge" }));
    });
    assert.equal(fallbackCalls, 0);
    assert.equal(bridgeCalls.length, 1);
  });

  const bridgeRecords = listAll({ logicalId: "logical-transport" });
  assert.equal(bridgeRecords.length, 1);
  const bridgeRecord = detailFor(bridgeRecords[0].id);
  assert.equal(bridgeRecord.transport, "antigravity_go_tls");
  assert.equal(bridgeRecord.observationPoint, "transport_bridge_request");
  assert.equal(bridgeRecord.requestHeaders?.authorization, "Bearer __GO_BRIDGE_SECRET__");
  assert.equal(bridgeRecord.requestBody, JSON.stringify({ request: "__GO_BRIDGE_BODY__" }));
  assert.equal(bridgeRecord.responseBody, JSON.stringify({ ok: "bridge" }));
  assert.equal(bridgeRecord.responseHeaders?.["x-transport"], "go");
  assert.equal(bridgeRecord.outcome, "success");

  await withGoTlsFlag(true, async () => {
    const failingBridge = {
      async send(): Promise<Response> {
        throw new AntigravityGoBridgeError("connection refused", {
          code: "ECONNREFUSED",
          isPreSend: true,
        });
      },
    };
    let fallbackCalls = 0;
    const fallbackFetch = async () => {
      fallbackCalls++;
      return jsonResponse({ ok: "fallback" });
    };
    const cliFetch = createAntigravityCliFetch("cli", {
      provider: "antigravity",
      connectionId: "conn-transport",
      model: "model-transport",
      bridgeOverride: failingBridge,
      fallbackFetch,
    });
    await capture.runWithAntigravityDiagnosticContext(
      { ...meta, logicalId: "logical-transport-fallback" },
      async () => {
        const response = await cliFetch(
          "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
          {
            method: "POST",
            headers: { Authorization: "Bearer __GO_FALLBACK_SECRET__" },
            body: JSON.stringify({ request: "__GO_FALLBACK_BODY__" }),
          }
        );
        assert.equal(await response.text(), JSON.stringify({ ok: "fallback" }));
      }
    );
    assert.equal(fallbackCalls, 1);
  });

  const fallbackRecords = listAll({ logicalId: "logical-transport-fallback" });
  assert.equal(fallbackRecords.length, 2);
  const [fallbackAttempt, bridgeAttempt] = fallbackRecords;
  assert.equal(bridgeAttempt.attemptNumber, 1);
  assert.equal(bridgeAttempt.transport, "antigravity_go_tls");
  assert.equal(bridgeAttempt.outcome, "transport_error");
  assert.equal(detailFor(bridgeAttempt.id).error?.code, "ECONNREFUSED");
  assert.equal(fallbackAttempt.attemptNumber, 2);
  assert.equal(fallbackAttempt.transport, "node_fetch");
  assert.equal(fallbackAttempt.retryReason, "transport_fallback");
  assert.equal(fallbackAttempt.outcome, "success");
  assert.equal(detailFor(fallbackAttempt.id).responseBody, JSON.stringify({ ok: "fallback" }));

  // Direct (non-cli/ide) fallback fetch is wrapped when diagnostics is enabled.
  let directCalls = 0;
  const directFallback = async () => {
    directCalls++;
    return jsonResponse({ ok: "ide" });
  };
  const ideFetch = createAntigravityCliFetch("ide", {
    provider: "antigravity",
    connectionId: "conn-transport",
    model: "model-transport",
    fallbackFetch: directFallback,
  });
  await capture.runWithAntigravityDiagnosticContext(
    { ...meta, logicalId: "logical-transport-ide" },
    async () => {
      const response = await ideFetch(
        "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
        { method: "POST", headers: { Authorization: "Bearer __IDE_SECRET__" }, body: "{}" }
      );
      await response.text();
    }
  );
  assert.equal(directCalls, 1);
  const ideRecords = listAll({ logicalId: "logical-transport-ide" });
  assert.equal(ideRecords.length, 1);
  assert.equal(ideRecords[0].transport, "node_fetch");
  assert.equal(ideRecords[0].observationPoint, "application_before_transport");
});

test("streaming capture does not alter chunks and marks truncation with bounded fragments", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 4096, maxStreamFragments: 3 });
  const chunks = Array.from(
    { length: 10 },
    (_, index) => `data: {"seq":${index + 1},"text":"chunk-${index + 1}"}\n\n`
  );
  const encoder = new TextEncoder();
  const fakeFetch = async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  let consumed = "";
  await capture.runWithAntigravityDiagnosticContext(
    {
      logicalId: "logical-truncated-stream",
      operation: "generate",
      provider: "antigravity",
      connectionId: "conn-stream",
      model: "model-stream",
      background: false,
      noLog: false,
    },
    async () => {
      const response = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:streamGenerateContent?alt=sse",
        { method: "POST", body: JSON.stringify({ prompt: "stream" }) },
        { transport: "node_fetch" }
      );
      consumed = await response.text();
    }
  );

  assert.equal(consumed, chunks.join(""), "client stream stays byte-for-byte identical");
  const record = detailFor(listAll({ logicalId: "logical-truncated-stream" })[0].id);
  assert.equal(record.streaming, true);
  assert.equal(record.responseTruncated, true);
  assert.equal(record.state, "truncated");
  assert.equal(record.outcome, "success");
  assert.equal(record.responseFragments?.length, 3);
  assert.deepEqual(
    record.responseFragments?.map((fragment) => fragment.seq),
    [1, 2, 3]
  );
  assert.equal(record.responseFragments?.[0].data, chunks[0]);
  assert.equal(
    record.responseBytes,
    chunks.reduce((total, chunk) => total + Buffer.byteLength(chunk), 0),
    "total observed bytes keep counting after the stored fragments stop"
  );
  assert.ok(record.responseBody === null);
});

test("fake secrets never reach ordinary application logs or API error text", async () => {
  resetDiagnostics();
  enable();
  const secret = "__FAKE_LOG_SECRET_DO_NOT_LEAK__";
  const logs: string[] = [];
  const originalConsole = {
    log: console.log,
    warn: console.warn,
    error: console.error,
  };
  console.log = (...args: unknown[]) => logs.push(JSON.stringify(args));
  console.warn = (...args: unknown[]) => logs.push(JSON.stringify(args));
  console.error = (...args: unknown[]) => logs.push(JSON.stringify(args));
  try {
    await assert.rejects(
      capture.runWithAntigravityDiagnosticContext(
        {
          logicalId: "logical-secret-error",
          operation: "generate",
          provider: "antigravity",
          connectionId: "conn-secret",
          model: "model-secret",
          background: false,
          noLog: false,
        },
        () =>
          capture.sendWithAntigravityDiagnostics(
            async () => {
              throw new Error(`transport failed with ${secret}`);
            },
            "https://example.invalid/v1internal:streamGenerateContent",
            {
              method: "POST",
              headers: { Authorization: `Bearer ${secret}` },
              body: JSON.stringify({ prompt: secret }),
            },
            { transport: "node_fetch" }
          )
      )
    );
    const status = db.getAntigravityHttpDiagnosticsStatus();
    assert.equal(JSON.stringify(status).includes(secret), false);
  } finally {
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
  }
  assert.equal(logs.join("\n").includes(secret), false);
  // The diagnostic store is allowed to keep full transport error text; only
  // application logs/status/error responses must stay clean.
  const record = detailFor(listAll({ logicalId: "logical-secret-error" })[0].id);
  assert.equal(record.error?.message?.includes(secret), true);
});
