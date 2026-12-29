import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-http-diag-capture-fix-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-http-diagnostics-capture-fix-key-0001";

const db = await import("../../src/lib/db/antigravityHttpDiagnostics.ts");
const diagnosticsStorage = await import("../../src/lib/db/antigravityHttpDiagnosticsStorage.ts");
const capture = await import("../../open-sse/utils/antigravityHttpDiagnostics.ts");

const DEFAULTS = db.DEFAULT_ANTIGRAVITY_HTTP_LIMITS;

test.after(() => {
  diagnosticsStorage.closeAntigravityHttpDiagnosticsStorage();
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

function details(connectionId: string) {
  return db
    .listAntigravityHttpAttempts({ connectionIds: [connectionId] }, { limit: 20, offset: 0 })
    .data.map((summary) => {
      const detail = db.getAntigravityHttpAttempt(summary.id);
      assert.ok(detail, `record ${summary.id} must exist`);
      return detail;
    });
}

function contextMeta(connectionId: string, logicalId = `logical-${connectionId}`) {
  return {
    logicalId,
    operation: "generate",
    provider: "antigravity",
    connectionId,
    model: "gemini-2.5-flash",
    background: false,
    noLog: false,
  };
}

function jsonResponse(value: unknown = { ok: true }) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runSend<T>(connectionId: string, fn: () => Promise<T>, noLog = false): Promise<T> {
  return capture.runWithAntigravityDiagnosticContext({ ...contextMeta(connectionId), noLog }, fn);
}

test("streamed init.body is pull-driven: fetch starts immediately and source is read only by the transport", async () => {
  resetDiagnostics();
  enable();
  const encoder = new TextEncoder();
  let sourcePullCount = 0;
  let sourceController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const source = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        sourceController = controller;
      },
      pull() {
        sourcePullCount++;
      },
    },
    { highWaterMark: 0 }
  );
  const fetchStarted = deferred();
  let fetchCalledAt = -1;
  const received: number[] = [];

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalledAt = sourcePullCount;
    assert.ok(init?.body instanceof ReadableStream, "transport must receive a wrapped stream");
    assert.notEqual(init.body, source, "diagnostics must not hand over the captured source");
    const reader = init.body.getReader();
    fetchStarted.resolve();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const byte of value) received.push(byte);
    }
    return jsonResponse({ ok: "stream" });
  };

  const sendPromise = runSend("conn-pull", () =>
    capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: source, duplex: "half" },
      { transport: "node_fetch" }
    )
  );

  await withTimeout(fetchStarted.promise, "fetch start");
  assert.equal(
    fetchCalledAt,
    0,
    "diagnostics must not read the source before calling the transport"
  );
  assert.ok(sourceController, "source controller must exist");
  sourceController.enqueue(encoder.encode("__FAKE_STREAM_PART_1__"));
  sourceController.enqueue(encoder.encode("__FAKE_STREAM_PART_2__"));
  sourceController.close();

  const response = await withTimeout(sendPromise, "stream send");
  assert.equal(await response.text(), JSON.stringify({ ok: "stream" }));
  assert.equal(
    new TextDecoder().decode(Uint8Array.from(received)),
    "__FAKE_STREAM_PART_1____FAKE_STREAM_PART_2__"
  );
  const [record] = details("conn-pull");
  assert.equal(record.requestBody, "__FAKE_STREAM_PART_1____FAKE_STREAM_PART_2__");
  assert.equal(
    record.requestBytes,
    Buffer.byteLength("__FAKE_STREAM_PART_1____FAKE_STREAM_PART_2__")
  );
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.equal(record.requestBodyCapture, "exact");
  assert.equal(record.state, "complete");
});

test("unfinished stream: transport is invoked before the source completes and abort finishes without hanging", async () => {
  resetDiagnostics();
  enable();
  let sourceCancelled = false;
  const source = new ReadableStream<Uint8Array>({
    start() {
      /* never enqueues or closes until aborted */
    },
    cancel() {
      sourceCancelled = true;
    },
  });
  const fetchStarted = deferred();
  const reason = new DOMException("__FAKE_ABORT_REASON__", "AbortError");
  const abortController = new AbortController();

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.body instanceof ReadableStream);
    const reader = init.body.getReader();
    const readPromise = reader.read();
    fetchStarted.resolve();
    await readPromise;
    return jsonResponse({ ok: "never" });
  };

  const sendPromise = runSend("conn-abort-stream", () =>
    capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:streamGenerateContent",
      {
        method: "POST",
        body: source,
        signal: abortController.signal,
        duplex: "half",
      },
      { transport: "node_fetch" }
    )
  );

  await withTimeout(fetchStarted.promise, "transport before source completion");
  abortController.abort(reason);
  await assert.rejects(withTimeout(sendPromise, "aborted stream send"), (error: unknown) => {
    assert.equal((error as { name?: string }).name, "AbortError");
    return true;
  });
  assert.equal(sourceCancelled, true, "abort must cancel the source without a background reader");
  const [record] = details("conn-abort-stream");
  assert.equal(record.outcome, "cancelled");
  assert.notEqual(record.state, "complete");
  assert.equal(record.state, "incomplete");
  assert.equal(record.requestBody, null);
  assert.equal(record.requestBytes, null);
  assert.equal(record.requestBodyStatus, "incomplete");
  assert.equal(record.requestBodyReason, "stream_cancelled");
});

test("cancellation before send keeps the transport error and never claims a complete streamed body", async () => {
  resetDiagnostics();
  enable();
  const reason = new DOMException("__FAKE_PRE_ABORT__", "AbortError");
  const abortController = new AbortController();
  abortController.abort(reason);
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("__FAKE_PRE_ABORT_BODY__"));
    },
  });
  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init?.signal, abortController.signal);
    throw reason;
  };

  await assert.rejects(
    runSend("conn-pre-abort", () =>
      capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:generateContent",
        { method: "POST", body: source, signal: abortController.signal, duplex: "half" },
        { transport: "node_fetch" }
      )
    ),
    (error: unknown) => error === reason
  );
  const [record] = details("conn-pre-abort");
  assert.equal(record.outcome, "cancelled");
  assert.equal(record.state, "incomplete");
  assert.equal(record.requestBodyStatus, "incomplete");
  assert.equal(record.requestBodyReason, "stream_cancelled");
  assert.equal(record.requestBytes, null);
});

test("source error is propagated unchanged and the partial capture is marked with stream_error", async () => {
  resetDiagnostics();
  enable();
  let sourceController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      sourceController = controller;
    },
  });
  const fetchStarted = deferred();
  const sourceError = new Error("__FAKE_SOURCE_FAILURE__");

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.body instanceof ReadableStream);
    const reader = init.body.getReader();
    const readPromise = reader.read();
    fetchStarted.resolve();
    await readPromise;
    return jsonResponse({ ok: "never" });
  };

  const sendPromise = runSend("conn-source-error", () =>
    capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: source, duplex: "half" },
      { transport: "node_fetch" }
    )
  );
  await withTimeout(fetchStarted.promise, "fetch start before source error");
  assert.ok(sourceController);
  sourceController.error(sourceError);
  await assert.rejects(withTimeout(sendPromise, "source error send"), (error: unknown) => {
    return error === sourceError;
  });
  const [record] = details("conn-source-error");
  assert.equal(record.outcome, "transport_error");
  assert.equal(record.state, "incomplete");
  assert.equal(record.requestBodyStatus, "incomplete");
  assert.equal(record.requestBodyReason, "stream_error");
  assert.equal(record.requestBytes, null);
});

test("transport error after a partial read keeps the failure and reports the actual capture reason", async () => {
  resetDiagnostics();
  enable();
  const encoder = new TextEncoder();
  let sourceController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      sourceController = controller;
    },
  });
  const firstChunk = encoder.encode("__FAKE_PARTIAL_BODY__");
  const transportError = new Error("__FAKE_TRANSPORT_FAILURE__");

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.body instanceof ReadableStream);
    const reader = init.body.getReader();
    const { value } = await reader.read();
    assert.deepEqual(Array.from(value ?? []), Array.from(firstChunk));
    throw transportError;
  };

  const sendPromise = runSend("conn-transport-error", () =>
    capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: source, duplex: "half" },
      { transport: "node_fetch" }
    )
  );
  assert.ok(sourceController);
  sourceController.enqueue(firstChunk);
  await assert.rejects(withTimeout(sendPromise, "transport error send"), (error: unknown) => {
    return error === transportError;
  });
  const [record] = details("conn-transport-error");
  assert.equal(record.outcome, "transport_error");
  assert.equal(record.state, "incomplete");
  assert.equal(record.requestBodyStatus, "incomplete");
  assert.equal(record.requestBodyReason, "transport_error");
  assert.equal(record.requestBytes, null);
  assert.equal(record.requestBody, "__FAKE_PARTIAL_BODY__");
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.equal(record.requestBodyCapture, "exact");
});

test("slow transport with a body above the limit receives every byte while capture stays bounded", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const encoder = new TextEncoder();
  const payload = "A".repeat(4_096);
  const chunks = Array.from({ length: 32 }, (_, index) =>
    payload.slice(index * 128, (index + 1) * 128)
  );
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  let received = "";
  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.ok(init?.body instanceof ReadableStream);
    const reader = init.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      await Promise.resolve();
    }
    received += decoder.decode();
    return jsonResponse({ ok: "slow" });
  };

  const response = await withTimeout(
    runSend("conn-slow-large", () =>
      capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:generateContent",
        { method: "POST", body: source, duplex: "half" },
        { transport: "node_fetch" }
      )
    ),
    "slow large send"
  );
  assert.equal(await response.text(), JSON.stringify({ ok: "slow" }));
  assert.equal(received, payload, "transport receives every byte in order");
  const [record] = details("conn-slow-large");
  assert.equal(record.requestBytes, Buffer.byteLength(payload));
  assert.equal(record.requestTruncated, true);
  assert.equal(record.requestBodyStatus, "truncated");
  assert.equal(record.requestBodyReason, "max_record_bytes");
  assert.ok(Buffer.byteLength(record.requestBody ?? "") <= 1_024);
  assert.equal(payload.startsWith(record.requestBody ?? ""), true);
  assert.equal(record.state, "truncated");
});

test("a stream inside a Request is wrapped in an equivalent Request without double consumption", async () => {
  resetDiagnostics();
  enable();
  const encoder = new TextEncoder();
  let sourceController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      sourceController = controller;
    },
  });
  const request = new Request("https://example.invalid/v1internal:generateContent", {
    method: "POST",
    headers: {
      Authorization: "Bearer __FAKE_REQUEST_STREAM_TOKEN__",
      "Content-Type": "application/json",
    },
    body: source,
    duplex: "half",
  } as RequestInit);
  const fetchStarted = deferred();
  let transportRequest: Request | null = null;
  let received = "";

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init, undefined);
    assert.ok(input instanceof Request);
    transportRequest = input;
    assert.equal(input.method, "POST");
    assert.equal(input.url, request.url);
    assert.equal(input.headers.get("authorization"), "Bearer __FAKE_REQUEST_STREAM_TOKEN__");
    const reader = input.body!.getReader();
    fetchStarted.resolve();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    received += decoder.decode();
    return jsonResponse({ ok: "request-stream" });
  };

  const sendPromise = runSend("conn-request-stream", () =>
    capture.sendWithAntigravityDiagnostics(fakeFetch, request, undefined, {
      transport: "node_fetch",
    })
  );
  await withTimeout(fetchStarted.promise, "request stream fetch start");
  assert.ok(sourceController);
  sourceController.enqueue(encoder.encode("__FAKE_REQUEST_"));
  sourceController.enqueue(encoder.encode("STREAM_BODY__"));
  sourceController.close();

  const response = await withTimeout(sendPromise, "request stream send");
  assert.equal(await response.text(), JSON.stringify({ ok: "request-stream" }));
  assert.ok(transportRequest);
  assert.notEqual(transportRequest, request);
  assert.equal(received, "__FAKE_REQUEST_STREAM_BODY__");
  const [record] = details("conn-request-stream");
  assert.equal(record.requestBody, "__FAKE_REQUEST_STREAM_BODY__");
  assert.equal(record.requestBytes, Buffer.byteLength("__FAKE_REQUEST_STREAM_BODY__"));
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.equal(record.requestBodyCapture, "exact");
  assert.equal(record.state, "complete");
});

test("noLog does not wrap or read a streamed body and stores no content", async () => {
  resetDiagnostics();
  enable();
  const secret = "__FAKE_NO_LOG_STREAM_SECRET__";
  let sourcePulled = false;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        sourcePulled = true;
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ prompt: secret })));
        controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  let receivedBody: unknown;
  let receivedText = "";

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(
      init?.body,
      source,
      "noLog must pass the original stream, not a diagnostic wrapper"
    );
    assert.equal(sourcePulled, false, "diagnostics must not read the body for noLog");
    receivedBody = init?.body;
    receivedText = await new Response(init?.body as ReadableStream<Uint8Array>).text();
    return jsonResponse({ echoed: secret });
  };

  const response = await withTimeout(
    runSend(
      "conn-nolog-stream",
      () =>
        capture.sendWithAntigravityDiagnostics(
          fakeFetch,
          "https://example.invalid/v1internal:generateContent?key=__FAKE_KEY__",
          { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: source },
          { transport: "node_fetch" }
        ),
      true
    ),
    "noLog stream send"
  );
  assert.equal(await response.text(), JSON.stringify({ echoed: secret }));
  assert.equal(receivedBody, source);
  assert.equal(receivedText, JSON.stringify({ prompt: secret }));
  const [record] = details("conn-nolog-stream");
  assert.equal(record.noLog, true);
  assert.equal(record.state, "skipped");
  assert.equal(record.requestBody, null);
  assert.equal(record.requestBytes, null);
  assert.equal(record.requestBodyStatus, "skipped");
  assert.equal(record.requestBodyReason, "no_log");
  assert.equal(record.requestBodyEncoding, null);
  assert.equal(record.requestBodyCapture, null);
  assert.equal(record.url, null);
  assert.equal(record.requestHeaders, null);
  assert.equal(JSON.stringify(record).includes(secret), false);
  const exported = db.listAntigravityHttpAttemptsForExport({
    connectionIds: ["conn-nolog-stream"],
  });
  assert.equal(JSON.stringify(exported).includes(secret), false);
});

test("parallel streamed requests keep their bodies and records isolated", async () => {
  resetDiagnostics();
  enable();
  const encoder = new TextEncoder();
  function makeStream(text: string, gate: Promise<void>) {
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        await gate;
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    });
  }
  const gateA = deferred();
  const gateB = deferred();
  const received: Record<string, string> = {};
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const connectionId = new URL(String(input)).searchParams.get("connection") ?? "unknown";
    const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    received[connectionId] = text;
    return jsonResponse({ connectionId });
  };

  const send = (connectionId: string, text: string, gate: Promise<void>) =>
    runSend(connectionId, () =>
      capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        `https://example.invalid/v1internal:generateContent?connection=${connectionId}`,
        { method: "POST", body: makeStream(text, gate), duplex: "half" },
        { transport: "node_fetch" }
      )
    );

  const first = send("conn-parallel-a", "__FAKE_PARALLEL_A__", gateA.promise);
  const second = send("conn-parallel-b", "__FAKE_PARALLEL_B__", gateB.promise);
  await Promise.resolve();
  gateB.resolve();
  gateA.resolve();
  const [firstResponse, secondResponse] = await withTimeout(
    Promise.all([first, second]),
    "parallel sends"
  );
  assert.equal(await firstResponse.text(), JSON.stringify({ connectionId: "conn-parallel-a" }));
  assert.equal(await secondResponse.text(), JSON.stringify({ connectionId: "conn-parallel-b" }));
  assert.equal(received["conn-parallel-a"], "__FAKE_PARALLEL_A__");
  assert.equal(received["conn-parallel-b"], "__FAKE_PARALLEL_B__");
  const [recordA] = details("conn-parallel-a");
  const [recordB] = details("conn-parallel-b");
  assert.equal(recordA.requestBody, "__FAKE_PARALLEL_A__");
  assert.equal(recordB.requestBody, "__FAKE_PARALLEL_B__");
  assert.equal(recordA.state, "complete");
  assert.equal(recordB.state, "complete");
  assert.equal(JSON.stringify(recordA).includes("__FAKE_PARALLEL_B__"), false);
  assert.equal(JSON.stringify(recordB).includes("__FAKE_PARALLEL_A__"), false);
});

test("Request with init.body null keeps the Request body and captures it exactly", async () => {
  resetDiagnostics();
  enable();
  const payload = JSON.stringify({ prompt: "__FAKE_NULL_INIT_BODY__" });
  const request = new Request("https://example.invalid/v1internal:generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
  });
  let sentText: string | null = null;
  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    // fetch() keeps the Request's own body when init.body is null.
    const effective = new Request(input, init);
    sentText = await effective.text();
    return jsonResponse({ ok: "null-init-body" });
  };

  const response = await runSend("conn-null-init-body", () =>
    capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      request,
      { body: null } as RequestInit,
      { transport: "node_fetch" }
    )
  );
  assert.equal(await response.text(), JSON.stringify({ ok: "null-init-body" }));
  assert.equal(sentText, payload, "transport must still send the Request body");
  const [record] = details("conn-null-init-body");
  assert.equal(record.requestBody, payload);
  assert.equal(record.requestBytes, Buffer.byteLength(payload));
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.equal(record.requestBodyCapture, "exact");
  assert.equal(record.state, "complete");
});
