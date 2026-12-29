import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-ag-http-diag-body-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-http-diagnostics-body-test-key-0001";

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

test("Request body is captured through a lazy wrapper without consuming the body handed to transport", async () => {
  resetDiagnostics();
  enable();
  const secret = "__FAKE_REQUEST_BODY_SECRET__";
  const payload = JSON.stringify({ prompt: secret });
  let receivedText: string | null = null;
  let receivedInput: Request | null = null;

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(init, undefined, "Request input must be passed through without an init override");
    assert.ok(input instanceof Request);
    assert.equal(input.bodyUsed, false, "capture must not consume the transport Request");
    assert.equal(input.url, request.url);
    assert.equal(input.method, request.method);
    assert.equal(input.headers.get("authorization"), request.headers.get("authorization"));
    receivedInput = input;
    receivedText = await input.text();
    return jsonResponse({ echo: "request" });
  };

  const request = new Request("https://example.invalid/v1internal:generateContent", {
    method: "POST",
    headers: {
      Authorization: "Bearer __FAKE_REQUEST_ACCESS_TOKEN__",
      "Content-Type": "application/json",
    },
    body: payload,
  });

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-request"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(fakeFetch, request, undefined, {
      transport: "node_fetch",
    });
    assert.equal(await response.text(), JSON.stringify({ echo: "request" }));
  });

  assert.ok(receivedInput, "transport receives an equivalent Request");
  assert.notEqual(receivedInput, request, "streaming bodies are wrapped in an equivalent Request");
  assert.equal(receivedText, payload, "transport receives the complete Request body");
  const [record] = details("conn-request");
  assert.equal(record.requestBody, payload);
  assert.equal(record.requestBytes, Buffer.byteLength(payload));
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyReason, null);
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.equal(record.requestBodyCapture, "exact");
  assert.equal(record.hasRequestBody, true);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "complete");
  assert.equal(record.requestHeaders?.authorization, "Bearer __FAKE_REQUEST_ACCESS_TOKEN__");

  const [summary] = db.listAntigravityHttpAttempts(
    { connectionIds: ["conn-request"] },
    { limit: 10, offset: 0 }
  ).data;
  assert.equal(summary.requestBodyStatus, "captured");
  assert.equal(summary.requestBodyReason, null);
  assert.equal(summary.requestBodyEncoding, "utf8");
  assert.equal(summary.requestBodyCapture, "exact");
  const status = db.getAntigravityHttpDiagnosticsStatus();
  assert.ok(status.supported.requestBodyStatuses.includes("unavailable"));
  assert.ok(status.supported.requestBodyReasons.includes("body_read_failed"));
});

test("oversized Request body is truncated in storage while transport receives the full body", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const payload = "R".repeat(4_096);
  let receivedText: string | null = null;

  const fakeFetch = async (input: RequestInfo | URL) => {
    assert.ok(input instanceof Request);
    receivedText = await input.text();
    return jsonResponse({ echo: "large-request" });
  };

  const request = new Request("https://example.invalid/v1internal:generateContent", {
    method: "POST",
    headers: { "Content-Length": String(Buffer.byteLength(payload)) },
    body: payload,
  });

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-request-large"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(fakeFetch, request, undefined, {
      transport: "node_fetch",
    });
    assert.equal(await response.text(), JSON.stringify({ echo: "large-request" }));
  });

  assert.equal(receivedText, payload, "transport receives the complete Request body");
  const [record] = details("conn-request-large");
  assert.equal(record.requestTruncated, true);
  assert.equal(record.requestBodyStatus, "truncated");
  assert.equal(record.requestBodyReason, "max_record_bytes");
  assert.equal(record.requestBytes, Buffer.byteLength(payload));
  assert.ok(Buffer.byteLength(record.requestBody ?? "") <= 1_024);
  assert.equal(payload.startsWith(record.requestBody ?? ""), true);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "truncated");
});

test("Blob body is serialized and the original Blob stays usable by the transport", async () => {
  resetDiagnostics();
  enable();
  const payload = JSON.stringify({ prompt: "__FAKE_BLOB_SECRET__" });
  const blob = new Blob([payload], { type: "application/json" });
  let receivedBody: unknown;
  let receivedText: string | null = null;

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    receivedBody = init?.body;
    assert.equal(init?.body, blob, "transport receives the original Blob object");
    receivedText = await (init?.body as Blob).text();
    return jsonResponse({ echo: "blob" });
  };

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-blob"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: blob },
      { transport: "node_fetch" }
    );
    assert.equal(await response.text(), JSON.stringify({ echo: "blob" }));
  });

  assert.equal(receivedBody, blob);
  assert.equal(receivedText, payload);
  assert.equal(await blob.text(), payload, "diagnostics must not consume the Blob");
  const [record] = details("conn-blob");
  assert.equal(record.requestBody, payload);
  assert.equal(record.requestBytes, blob.size);
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyReason, null);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "complete");
});

test("FormData body records the multipart payload while transport receives the same FormData", async () => {
  resetDiagnostics();
  enable();
  const form = new FormData();
  form.append("prompt", "__FAKE_FORM_FIELD__");
  form.append(
    "reference",
    new Blob(["__FAKE_FORM_FILE_BYTES__"], { type: "text/plain" }),
    "note.txt"
  );
  let receivedBody: unknown;
  let sentMultipart = "";

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    receivedBody = init?.body;
    assert.equal(init?.body, form, "transport receives the original FormData object");
    sentMultipart = await new Response(init?.body as FormData).text();
    return jsonResponse({ echo: "form" });
  };

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-form"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: form },
      { transport: "node_fetch" }
    );
    assert.equal(await response.text(), JSON.stringify({ echo: "form" }));
  });

  assert.equal(receivedBody, form);
  assert.match(sentMultipart, /__FAKE_FORM_FIELD__/);
  assert.match(sentMultipart, /__FAKE_FORM_FILE_BYTES__/);
  assert.match(sentMultipart, /note\.txt/);
  assert.equal(form.get("prompt"), "__FAKE_FORM_FIELD__", "FormData entries are unchanged");
  const [record] = details("conn-form");
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyReason, null);
  assert.match(record.requestBody ?? "", /name="prompt"/);
  assert.match(record.requestBody ?? "", /__FAKE_FORM_FIELD__/);
  assert.match(record.requestBody ?? "", /name="reference"; filename="note\.txt"/);
  assert.match(record.requestBody ?? "", /__FAKE_FORM_FILE_BYTES__/);
  assert.equal(record.requestBytes, Buffer.byteLength(record.requestBody ?? ""));
  assert.equal(record.requestTruncated, false);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "complete");
});

test("ReadableStream body is captured by a pull-driven wrapper and the transport reads all chunks", async () => {
  resetDiagnostics();
  enable();
  const chunks = ["__FAKE_STREAM_PART_1__", "-", "__FAKE_STREAM_PART_2__"];
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  let receivedText: string | null = null;

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.notEqual(
      init?.body,
      stream,
      "transport must receive the pull-driven wrapper, not the source"
    );
    assert.ok(init?.body instanceof ReadableStream);
    receivedText = await new Response(init.body).text();
    return jsonResponse({ echo: "stream" });
  };

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-stream"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: stream },
      { transport: "node_fetch" }
    );
    assert.equal(await response.text(), JSON.stringify({ echo: "stream" }));
  });

  assert.equal(
    receivedText,
    chunks.join(""),
    "transport reads the complete, unchanged stream body"
  );
  const [record] = details("conn-stream");
  assert.equal(record.requestBody, chunks.join(""));
  assert.equal(record.requestBytes, Buffer.byteLength(chunks.join("")));
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyReason, null);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "complete");
});

test("oversized stream body keeps only the prefix, reports the full declared size and never marks complete", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const chunks = Array.from({ length: 12 }, (_, index) => `chunk-${index + 1}-${"S".repeat(120)}`);
  const fullText = chunks.join("");
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  let receivedText: string | null = null;

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    receivedText = await new Response(init?.body as ReadableStream<Uint8Array>).text();
    return jsonResponse({ echo: "large-stream" });
  };

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-stream-large"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      {
        method: "POST",
        headers: { "Content-Length": String(Buffer.byteLength(fullText)) },
        body: stream,
      },
      { transport: "node_fetch" }
    );
    assert.equal(await response.text(), JSON.stringify({ echo: "large-stream" }));
  });

  assert.equal(
    receivedText,
    fullText,
    "transport still receives every byte of the oversized stream"
  );
  const [record] = details("conn-stream-large");
  assert.equal(record.requestTruncated, true);
  assert.equal(record.requestBodyStatus, "truncated");
  assert.equal(record.requestBodyReason, "max_record_bytes");
  assert.equal(record.requestBytes, Buffer.byteLength(fullText));
  assert.ok(
    Buffer.byteLength(record.requestBody ?? "") <= 1_024,
    "stored stream body must stay within maxRecordBytes"
  );
  assert.equal(fullText.startsWith(record.requestBody ?? ""), true);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "truncated");
});

test("binary ArrayBuffer and Uint8Array bodies are captured and passed to transport unchanged", async () => {
  resetDiagnostics();
  enable();
  const payload = JSON.stringify({ bytes: "__FAKE_BINARY_PAYLOAD__" });
  const bytes = new TextEncoder().encode(payload);
  const arrayBuffer = bytes.buffer.slice(0) as ArrayBuffer;
  const view = new Uint8Array(bytes);
  const received: unknown[] = [];

  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    received.push(init?.body);
    const body = init?.body;
    const actual =
      body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : new Uint8Array(
            (body as Uint8Array).buffer,
            (body as Uint8Array).byteOffset,
            (body as Uint8Array).byteLength
          );
    assert.deepEqual(Array.from(actual), Array.from(bytes));
    return jsonResponse({ echo: "binary" });
  };

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-binary"), async () => {
    for (const body of [arrayBuffer, view]) {
      const response = await capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:generateContent",
        { method: "POST", body },
        { transport: "node_fetch" }
      );
      assert.equal(await response.text(), JSON.stringify({ echo: "binary" }));
    }
  });

  assert.equal(received[0], arrayBuffer, "ArrayBuffer is passed through by reference");
  assert.equal(received[1], view, "Uint8Array is passed through by reference");
  const records = details("conn-binary");
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.requestBody, payload);
    assert.equal(record.requestBytes, bytes.byteLength);
    assert.equal(record.requestTruncated, false);
    assert.equal(record.requestBodyStatus, "captured");
    assert.equal(record.requestBodyReason, null);
    assert.equal(record.outcome, "success");
    assert.equal(record.state, "complete");
  }
});

test("a body that cannot be observed marks the record incomplete with an explicit reason", async () => {
  resetDiagnostics();
  enable();
  const unsupportedBody = { marker: "__FAKE_UNSUPPORTED_BODY__" };
  const fakeFetch = async () => jsonResponse({ echo: "unsupported" });

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-unsupported"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(
      fakeFetch,
      "https://example.invalid/v1internal:generateContent",
      { method: "POST", body: unsupportedBody as unknown as BodyInit },
      { transport: "node_fetch" }
    );
    assert.equal(await response.text(), JSON.stringify({ echo: "unsupported" }));
  });

  const [record] = details("conn-unsupported");
  assert.equal(record.requestBody, null);
  assert.equal(record.requestBytes, null);
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "unavailable");
  assert.equal(record.requestBodyReason, "unsupported_body_type");
  assert.equal(record.hasRequestBody, false);
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "incomplete", "a missing body must never produce state=complete");
});

test("a used Request body is reported unavailable with request_body_used and state incomplete", async () => {
  resetDiagnostics();
  enable();
  const request = new Request("https://example.invalid/v1internal:generateContent", {
    method: "POST",
    body: JSON.stringify({ prompt: "__FAKE_USED_BODY__" }),
  });
  await request.text();
  assert.equal(request.bodyUsed, true);
  const fakeFetch = async () => jsonResponse({ echo: "used" });

  await capture.runWithAntigravityDiagnosticContext(contextMeta("conn-used"), async () => {
    const response = await capture.sendWithAntigravityDiagnostics(fakeFetch, request, undefined, {
      transport: "node_fetch",
    });
    assert.equal(await response.text(), JSON.stringify({ echo: "used" }));
  });

  const [record] = details("conn-used");
  assert.equal(record.requestBody, null);
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "unavailable");
  assert.equal(record.requestBodyReason, "request_body_used");
  assert.equal(record.outcome, "success");
  assert.equal(record.state, "incomplete");
});

test("noLog with a Request body stores a skipped shell and leaves transport body intact", async () => {
  resetDiagnostics();
  enable();
  const secret = "__FAKE_NO_LOG_REQUEST_BODY__";
  const payload = JSON.stringify({ prompt: secret });
  let receivedText: string | null = null;

  const fakeFetch = async (input: RequestInfo | URL) => {
    assert.ok(input instanceof Request);
    assert.equal(input.bodyUsed, false, "noLog must not clone/read the transport body");
    receivedText = await input.text();
    return jsonResponse({ echoed: secret });
  };

  const request = new Request("https://example.invalid/v1internal:generateContent", {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}` },
    body: payload,
  });

  await capture.runWithAntigravityDiagnosticContext(
    { ...contextMeta("conn-nolog-request"), noLog: true },
    async () => {
      const response = await capture.sendWithAntigravityDiagnostics(fakeFetch, request, undefined, {
        transport: "node_fetch",
      });
      assert.equal(await response.text(), JSON.stringify({ echoed: secret }));
    }
  );

  assert.equal(receivedText, payload);
  const [record] = details("conn-nolog-request");
  assert.equal(record.noLog, true);
  assert.equal(record.state, "skipped");
  assert.equal(record.requestBody, null);
  assert.equal(record.requestBytes, null);
  assert.equal(record.requestTruncated, false);
  assert.equal(record.requestBodyStatus, "skipped");
  assert.equal(record.requestBodyReason, "no_log");
  assert.equal(record.url, null);
  assert.equal(record.requestHeaders, null);
  assert.equal(JSON.stringify(record).includes(secret), false);
});
