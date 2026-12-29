import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-ag-http-diag-body-encoding-")
);
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.STORAGE_ENCRYPTION_KEY = "synthetic-ag-http-diagnostics-body-encoding-key-0001";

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

function contextMeta(connectionId: string) {
  return {
    logicalId: `logical-${connectionId}`,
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

function decodeBody(record: {
  requestBody: string | null;
  requestBodyEncoding: string | null;
}): Uint8Array | null {
  if (record.requestBody === null) return null;
  if (record.requestBodyEncoding === "base64") {
    return new Uint8Array(Buffer.from(record.requestBody, "base64"));
  }
  return new Uint8Array(Buffer.from(record.requestBody, "utf8"));
}

function assertBytesEqual(actual: Uint8Array | null, expected: Uint8Array, label: string) {
  assert.ok(actual, `${label}: bytes must be captured`);
  assert.deepEqual(Array.from(actual), Array.from(expected), label);
}

async function readBodyBytes(body: BodyInit | null | undefined): Promise<Uint8Array | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof ReadableStream) {
    return new Uint8Array(await new Response(body).arrayBuffer());
  }
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return new Uint8Array(body).slice();
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
  }
  return null;
}

async function sendInitBody(
  connectionId: string,
  body: BodyInit,
  headers: Record<string, string> = { "Content-Type": "application/octet-stream" }
): Promise<{ received: Uint8Array | null; record: Awaited<ReturnType<typeof details>>[number] }> {
  let received: Uint8Array | null = null;
  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    received = await readBodyBytes(init?.body);
    return jsonResponse({ ok: connectionId });
  };
  const response = await capture.runWithAntigravityDiagnosticContext(
    contextMeta(connectionId),
    () =>
      capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        `https://example.invalid/v1internal:generateContent?connection=${connectionId}`,
        { method: "POST", headers, body },
        { transport: "node_fetch" }
      )
  );
  assert.equal(await response.text(), JSON.stringify({ ok: connectionId }));
  const [record] = details(connectionId);
  assert.ok(record, `record for ${connectionId} must exist`);
  return { received, record };
}

test("binary and unusual bodies round-trip byte-exactly through storage and export", async () => {
  resetDiagnostics();
  enable();
  const encoder = new TextEncoder();
  const cases: Array<{
    name: string;
    bytes: Uint8Array;
    encoding: "utf8" | "base64";
  }> = [
    { name: "invalid bytes with NUL", bytes: Uint8Array.from([255, 0, 128]), encoding: "base64" },
    { name: "NUL bytes", bytes: Uint8Array.from([0, 0, 0, 0]), encoding: "base64" },
    { name: "invalid UTF-8", bytes: Uint8Array.from([0xc3, 0x28]), encoding: "base64" },
    { name: "valid multibyte text", bytes: encoder.encode("Привет, мир 🌍"), encoding: "utf8" },
    {
      name: "text with an invalid byte",
      bytes: Uint8Array.from([...encoder.encode("hello"), 0xff]),
      encoding: "base64",
    },
    {
      name: "UTF-8 BOM text",
      bytes: Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63]),
      encoding: "utf8",
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const connectionId = `conn-encoding-${index}`;
    const { received, record } = await sendInitBody(connectionId, entry.bytes as BodyInit);
    assertBytesEqual(received, entry.bytes, `${entry.name}: transport bytes`);
    assert.equal(record.requestBodyEncoding, entry.encoding, `${entry.name}: encoding`);
    assert.equal(record.requestBodyCapture, "exact", `${entry.name}: capture fidelity`);
    assert.equal(record.requestBodyStatus, "captured", `${entry.name}: status`);
    assert.equal(record.requestBodyReason, null);
    assert.equal(record.requestTruncated, false);
    assert.equal(record.requestBytes, entry.bytes.byteLength);
    assert.equal(record.state, "complete");
    assertBytesEqual(decodeBody(record), entry.bytes, `${entry.name}: restored bytes`);

    const exported = db.listAntigravityHttpAttemptsForExport({ connectionIds: [connectionId] });
    assert.equal(exported.length, 1);
    assert.equal(exported[0].requestBodyEncoding, entry.encoding);
    assert.equal(exported[0].requestBodyCapture, "exact");
    assertBytesEqual(decodeBody(exported[0]), entry.bytes, `${entry.name}: exported bytes`);
    const [summary] = db.listAntigravityHttpAttempts(
      { connectionIds: [connectionId] },
      { limit: 5, offset: 0 }
    ).data;
    assert.equal(summary.requestBodyEncoding, entry.encoding);
    assert.equal(summary.requestBodyCapture, "exact");
  }
});

test("ArrayBuffer, offset Uint8Array, Blob, stream and Request variants preserve exact bytes", async () => {
  resetDiagnostics();
  enable();
  const binary = Uint8Array.from([255, 0, 128, 1, 2, 0, 254]);
  const connectionResults: Array<{
    connectionId: string;
    bytes: Uint8Array;
  }> = [];

  {
    const buffer = binary.buffer.slice(0) as ArrayBuffer;
    const connectionId = "conn-body-arraybuffer";
    const { received, record } = await sendInitBody(connectionId, buffer);
    connectionResults.push({ connectionId, bytes: binary });
    assertBytesEqual(received, binary, "ArrayBuffer transport bytes");
    assertBytesEqual(decodeBody(record), binary, "ArrayBuffer restored bytes");
    assert.equal(record.requestBodyEncoding, "base64");
  }
  {
    const backing = new Uint8Array([9, 9, 9, ...binary, 9, 9]);
    const view = new Uint8Array(backing.buffer, 3, binary.byteLength);
    const connectionId = "conn-body-view-offset";
    const { received, record } = await sendInitBody(connectionId, view);
    connectionResults.push({ connectionId, bytes: binary });
    assertBytesEqual(received, binary, "offset view transport bytes");
    assertBytesEqual(decodeBody(record), binary, "offset view restored bytes");
    assert.equal(record.requestBytes, binary.byteLength);
    assert.equal(record.requestBodyEncoding, "base64");
  }
  {
    const connectionId = "conn-body-blob";
    const blob = new Blob([binary], { type: "application/octet-stream" });
    const { received, record } = await sendInitBody(connectionId, blob);
    connectionResults.push({ connectionId, bytes: binary });
    assertBytesEqual(received, binary, "Blob transport bytes");
    assertBytesEqual(decodeBody(record), binary, "Blob restored bytes");
    assert.equal(await blob.arrayBuffer().then((b) => b.byteLength), binary.byteLength);
    assert.equal(record.requestBodyEncoding, "base64");
  }
  {
    const connectionId = "conn-body-stream-binary";
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(binary.slice(0, 3));
        controller.enqueue(binary.slice(3));
        controller.close();
      },
    });
    const { received, record } = await sendInitBody(connectionId, stream);
    connectionResults.push({ connectionId, bytes: binary });
    assertBytesEqual(received, binary, "stream transport bytes");
    assertBytesEqual(decodeBody(record), binary, "stream restored bytes");
    assert.equal(record.requestBodyEncoding, "base64");
    assert.equal(record.requestBodyCapture, "exact");
    assert.equal(record.state, "complete");
  }
  {
    const connectionId = "conn-body-request-binary";
    const request = new Request(
      "https://example.invalid/v1internal:generateContent?connection=conn-body-request-binary",
      {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: binary.buffer.slice(0) as ArrayBuffer,
      }
    );
    let received: Uint8Array | null = null;
    const fakeFetch = async (input: RequestInfo | URL) => {
      assert.ok(input instanceof Request);
      received = new Uint8Array(await input.arrayBuffer());
      return jsonResponse({ ok: connectionId });
    };
    const response = await capture.runWithAntigravityDiagnosticContext(
      contextMeta(connectionId),
      () =>
        capture.sendWithAntigravityDiagnostics(fakeFetch, request, undefined, {
          transport: "node_fetch",
        })
    );
    assert.equal(await response.text(), JSON.stringify({ ok: connectionId }));
    const [record] = details(connectionId);
    connectionResults.push({ connectionId, bytes: binary });
    assertBytesEqual(received, binary, "Request transport bytes");
    assertBytesEqual(decodeBody(record), binary, "Request restored bytes");
    assert.equal(record.requestBodyEncoding, "base64");
    assert.equal(record.state, "complete");
  }

  for (const { connectionId, bytes } of connectionResults) {
    const [record] = details(connectionId);
    assertBytesEqual(decodeBody(record), bytes, `${connectionId}: stored bytes`);
  }
});

test("FormData is explicitly marked as a reconstructed copy", async () => {
  resetDiagnostics();
  enable();
  const form = new FormData();
  form.append("prompt", "__FAKE_FORM_RECONSTRUCTED__");
  let sentBody: unknown;
  const fakeFetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    sentBody = init?.body;
    assert.equal(init?.body, form, "transport receives the original FormData");
    return jsonResponse({ ok: "form" });
  };
  const response = await capture.runWithAntigravityDiagnosticContext(
    contextMeta("conn-form-reconstructed"),
    () =>
      capture.sendWithAntigravityDiagnostics(
        fakeFetch,
        "https://example.invalid/v1internal:generateContent",
        { method: "POST", body: form },
        { transport: "node_fetch" }
      )
  );
  assert.equal(await response.text(), JSON.stringify({ ok: "form" }));
  assert.equal(sentBody, form);
  const [record] = details("conn-form-reconstructed");
  assert.equal(record.requestBodyCapture, "reconstructed");
  assert.equal(record.requestBodyStatus, "captured");
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.match(record.requestBody ?? "", /__FAKE_FORM_RECONSTRUCTED__/);
  assert.notEqual(record.requestBodyCapture, "exact");
});

test("truncation at a multibyte character boundary keeps an exact byte prefix", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const encoder = new TextEncoder();
  const original = encoder.encode("€".repeat(500)); // 3 bytes per char, limit cuts inside a char
  const { received, record } = await sendInitBody("conn-truncate-multibyte", original as BodyInit);
  assertBytesEqual(received, original, "transport receives the complete multibyte body");
  assert.equal(record.requestTruncated, true);
  assert.equal(record.requestBodyStatus, "truncated");
  assert.equal(record.requestBodyReason, "max_record_bytes");
  assert.equal(record.requestBytes, original.byteLength);
  assert.equal(record.state, "truncated");
  const restored = decodeBody(record);
  assert.ok(restored && restored.byteLength > 0 && restored.byteLength <= 1_024);
  assertBytesEqual(restored, original.slice(0, restored!.byteLength), "stored prefix is exact");
  if (record.requestBodyEncoding === "utf8") {
    assert.equal(record.requestBody?.includes("\uFFFD"), false);
  }
});

test("truncation that lands on a character boundary stores valid text losslessly", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const encoder = new TextEncoder();
  const original = encoder.encode("é".repeat(600)); // 2 bytes per char, 512 chars fit exactly
  const { received, record } = await sendInitBody(
    "conn-truncate-char-boundary",
    original as BodyInit
  );
  assertBytesEqual(received, original, "transport receives the complete text body");
  assert.equal(record.requestTruncated, true);
  assert.equal(record.requestBodyStatus, "truncated");
  assert.equal(record.requestBodyEncoding, "utf8");
  assert.equal(record.requestBytes, original.byteLength);
  assert.equal(record.state, "truncated");
  const restored = decodeBody(record);
  assert.ok(restored && restored.byteLength > 0 && restored.byteLength <= 1_024);
  assert.equal(record.requestBody, "é".repeat(restored!.byteLength / 2));
  assertBytesEqual(
    restored,
    original.slice(0, restored!.byteLength),
    "stored text prefix is exact"
  );
});

test("truncation of binary bodies stores an exact base64 prefix with correct sizes", async () => {
  resetDiagnostics();
  enable({ maxRecordBytes: 1_024 });
  const original = new Uint8Array(2_000);
  for (let index = 0; index < original.length; index++) {
    original[index] = index % 256;
  }
  const { received, record } = await sendInitBody("conn-truncate-binary", original as BodyInit);
  assertBytesEqual(received, original, "transport receives the complete binary body");
  assert.equal(record.requestTruncated, true);
  assert.equal(record.requestBodyStatus, "truncated");
  assert.equal(record.requestBodyReason, "max_record_bytes");
  assert.equal(record.requestBodyEncoding, "base64");
  assert.equal(record.requestBytes, original.byteLength);
  assert.equal(record.state, "truncated");
  const restored = decodeBody(record);
  assert.ok(restored && restored.byteLength > 0 && restored.byteLength <= 1_024);
  assertBytesEqual(restored, original.slice(0, restored!.byteLength), "base64 prefix is exact");
});

test("status advertises the new encoding and fidelity contract", () => {
  const status = db.getAntigravityHttpDiagnosticsStatus();
  assert.ok(status.supported.requestBodyEncodings.includes("utf8"));
  assert.ok(status.supported.requestBodyEncodings.includes("base64"));
  assert.ok(status.supported.requestBodyCaptures.includes("exact"));
  assert.ok(status.supported.requestBodyCaptures.includes("reconstructed"));
  assert.ok(status.supported.requestBodyCaptures.includes("legacy"));
  assert.ok(status.supported.requestBodyStatuses.includes("pending"));
  assert.ok(status.supported.requestBodyStatuses.includes("incomplete"));
  assert.ok(status.supported.requestBodyReasons.includes("stream_error"));
  assert.ok(status.supported.requestBodyReasons.includes("stream_cancelled"));
  assert.ok(status.supported.requestBodyReasons.includes("stream_not_consumed"));
  assert.ok(status.supported.requestBodyReasons.includes("transport_error"));
});
