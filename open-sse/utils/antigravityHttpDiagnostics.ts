/**
 * Full diagnostic journal for physical HTTP sends OmniRoute performs against
 * Antigravity (generation/SSE, OAuth refresh, project bootstrap, catalog,
 * quotas, connection/credits checks, version feeds and their retries/fallbacks).
 *
 * Off by default: when the operator has not enabled the journal (or the mode
 * expired) every wrapped fetch is delegated unchanged with no response tap.
 * With noLog (API key or x-omniroute-no-log) only metadata without URLs,
 * headers, bodies, fragments or error text is stored.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  getAntigravityHttpDiagnosticsCaptureConfig,
  insertAntigravityHttpAttempt,
  updateAntigravityHttpAttempt,
  type AntigravityHttpAttemptResponsePatch,
  type AntigravityHttpDiagnosticError,
  type AntigravityHttpDiagnosticFragment,
  type AntigravityHttpDiagnosticsCaptureConfig,
  type AntigravityHttpOperation,
  type AntigravityHttpOutcome,
  type AntigravityHttpRecordState,
  type AntigravityHttpRequestBodyCapture,
  type AntigravityHttpRequestBodyEncoding,
  type AntigravityHttpRequestBodyReason,
  type AntigravityHttpRequestBodyStatus,
} from "@/lib/db/antigravityHttpDiagnostics";
import { currentCaptureNoLog } from "./providerRequestCaptureContext.ts";

export type AntigravityFetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export type AntigravityDiagnosticRuntime = {
  attempts: number;
  last: {
    logicalId: string;
    operation: string;
    url: string | null;
    transport: string;
  } | null;
};

export type AntigravityDiagnosticContextMeta = {
  logicalId?: string;
  operation?: string;
  provider?: string | null;
  connectionId?: string | null;
  model?: string | null;
  background?: boolean;
  noLog?: boolean;
  newLogicalRequest?: boolean;
  runtime?: AntigravityDiagnosticRuntime;
};

export type AntigravityDiagnosticState = {
  logicalId: string;
  operation: string;
  provider: string;
  connectionId: string | null;
  model: string | null;
  background: boolean;
  noLog: boolean;
  runtime: AntigravityDiagnosticRuntime;
};

export type PreparedAntigravityRequest = {
  url: string;
  method: string;
  headers?: Record<string, string> | Array<[string, string]> | Headers | null;
  body?: string | Uint8Array | ArrayBuffer | null;
  signal?: AbortSignal | null;
};

export type AntigravitySendOptions = {
  transport?: string;
  observationPoint?: string;
  provider?: string | null;
  operation?: string;
  connectionId?: string | null;
  model?: string | null;
  background?: boolean;
  noLog?: boolean;
  retryReason?: string | null;
  preparedRequest?: PreparedAntigravityRequest;
  signal?: AbortSignal | null;
};

type SendMeta = {
  retryReason?: string | null;
  operation?: string;
  connectionId?: string | null;
  model?: string | null;
  provider?: string | null;
};

type RequestSnapshot = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  bytes: number | null;
  truncated: boolean;
  requestBodyStatus: AntigravityHttpRequestBodyStatus;
  requestBodyReason: AntigravityHttpRequestBodyReason | null;
  requestBodyEncoding: AntigravityHttpRequestBodyEncoding | null;
  requestBodyCapture: AntigravityHttpRequestBodyCapture | null;
};

type ActiveCapture = {
  recordId: string;
  attemptId: string;
  startedAt: number;
  requestTruncated: boolean;
  requestBodyIncomplete: boolean;
  noLog: boolean;
  status: number | null;
  responseHeaders: Record<string, string> | null;
  streaming: boolean;
  responseTruncated: boolean;
  responseText: string | null;
  fragments: AntigravityHttpDiagnosticFragment[] | null;
  responseBytes: number;
  ended: boolean;
  lastFlushAt: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  maxRecordBytes: number;
  maxFragments: number;
  storedBytes: number;
  signal: AbortSignal | null;
  streamingBody: StreamingBodyCapture | null;
};

type DiagnosticsGlobalState = {
  capture: AsyncLocalStorage<AntigravityDiagnosticState>;
  sendMeta: AsyncLocalStorage<SendMeta>;
};
const STATE_KEY = Symbol.for("omniroute.antigravityHttpDiagnostics.state");
const INSTRUMENTED_FETCH = Symbol.for("omniroute.antigravityHttpDiagnostics.fetch");

function getGlobalState(): DiagnosticsGlobalState {
  const store = globalThis as typeof globalThis & { [STATE_KEY]?: DiagnosticsGlobalState };
  if (!store[STATE_KEY]) {
    store[STATE_KEY] = {
      capture: new AsyncLocalStorage<AntigravityDiagnosticState>(),
      sendMeta: new AsyncLocalStorage<SendMeta>(),
    };
  }
  return store[STATE_KEY];
}

const state = getGlobalState();

export function createAntigravityDiagnosticRuntime(): AntigravityDiagnosticRuntime {
  return { attempts: 0, last: null };
}

export function isAntigravityProvider(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === "antigravity" || normalized === "agy";
}

export function normalizeAntigravityOperation(value: unknown, url?: string | null): string {
  const candidate =
    typeof value === "string" && value.trim() && value.trim() !== "other" ? value.trim() : null;
  if (candidate) return candidate;
  return inferAntigravityOperationFromUrl(url ?? "");
}

export function inferAntigravityOperationFromUrl(url: string): AntigravityHttpOperation {
  const lower = url.toLowerCase();
  if (
    lower.includes("antigravity-hub-auto-updater") ||
    lower.includes("antigravity-cli-auto-updater")
  ) {
    return "version_feed";
  }
  if (lower.includes("oauth2.googleapis.com/token") || lower.endsWith("/token")) {
    return "oauth_refresh";
  }
  if (lower.includes("retrieveuserquotasummary")) return "retrieve_user_quota_summary";
  if (lower.includes("retrieveuserquota")) return "retrieve_user_quota";
  if (lower.includes("fetchavailablemodels")) return "fetch_available_models";
  if (lower.includes("loadcodeassist")) return "load_code_assist";
  if (lower.includes("onboarduser")) return "onboard_user";
  if (lower.includes("streamgeneratecontent") || lower.includes("generatecontent")) {
    return "generate";
  }
  if (lower.includes("userinfo")) return "oauth_userinfo";
  if (lower.includes("/v1internal:models") || lower.includes("/models")) return "models_discovery";
  return "other";
}

export function currentAntigravityDiagnosticState(): AntigravityDiagnosticState | undefined {
  return state.capture.getStore();
}

export function runWithAntigravityDiagnosticContext<T>(
  meta: AntigravityDiagnosticContextMeta | null | undefined,
  fn: () => T
): T {
  const parent = state.capture.getStore();
  const safeMeta = meta ?? {};
  const captureNoLog = currentCaptureNoLog() === true;
  const sameLogicalRequest =
    parent !== undefined &&
    safeMeta.newLogicalRequest !== true &&
    (safeMeta.logicalId === undefined || safeMeta.logicalId === parent.logicalId);
  const runtime =
    safeMeta.runtime ??
    (sameLogicalRequest ? parent.runtime : createAntigravityDiagnosticRuntime());
  const next: AntigravityDiagnosticState = sameLogicalRequest
    ? {
        logicalId: safeMeta.logicalId ?? parent.logicalId,
        operation: safeMeta.operation ?? parent.operation,
        provider:
          safeMeta.provider !== undefined ? (safeMeta.provider ?? "antigravity") : parent.provider,
        connectionId:
          safeMeta.connectionId !== undefined ? safeMeta.connectionId : parent.connectionId,
        model: safeMeta.model !== undefined ? safeMeta.model : parent.model,
        background: parent.background,
        noLog: parent.noLog || safeMeta.noLog === true || captureNoLog,
        runtime,
      }
    : {
        logicalId: safeMeta.logicalId ?? randomUUID(),
        operation: safeMeta.operation ?? "other",
        provider: safeMeta.provider ?? "antigravity",
        connectionId: safeMeta.connectionId ?? null,
        model: safeMeta.model ?? null,
        background: safeMeta.background ?? safeMeta.operation !== "generate",
        noLog: safeMeta.noLog === true || parent?.noLog === true || captureNoLog,
        runtime,
      };
  return state.capture.run(next, fn);
}

export type AntigravityRequestContextMeta = {
  logicalId?: string | null;
  operation?: string;
  provider?: string | null;
  connectionId?: string | null;
  model?: string | null;
  noLog?: boolean;
  runtime?: AntigravityDiagnosticRuntime;
};

/**
 * Run a client-request operation (for example a proactive or reactive token refresh) under
 * the request's own logical id and noLog policy. Non-Antigravity providers pass through.
 */
export function runWithAntigravityRequestContext<T>(
  meta: AntigravityRequestContextMeta,
  fn: () => T
): T {
  if (!isAntigravityProvider(meta.provider)) return fn();
  return runWithAntigravityDiagnosticContext(
    {
      logicalId: meta.logicalId || undefined,
      operation: meta.operation ?? "oauth_refresh",
      provider: meta.provider,
      connectionId: meta.connectionId ?? null,
      model: meta.model ?? null,
      background: false,
      noLog: meta.noLog === true,
      runtime: meta.runtime,
    },
    fn
  );
}

export type AntigravityRefreshContextMeta = {
  operation?: string;
  provider?: string | null;
  connectionId?: string | null;
  model?: string | null;
  logicalId?: string | null;
  noLog?: boolean;
};

/**
 * Run a token refresh. Inside a request diagnostic context it stays linked to the client
 * request (same logicalId, background flag and noLog policy). Without a parent context it
 * starts an explicit standalone background context with its own logical id.
 */
export function runWithAntigravityRefreshContext<T>(
  meta: AntigravityRefreshContextMeta,
  fn: () => T
): T {
  if (!isAntigravityProvider(meta.provider)) return fn();
  const parent = state.capture.getStore();
  if (parent) {
    return runWithAntigravityDiagnosticContext(
      {
        logicalId: meta.logicalId ?? parent.logicalId,
        operation: meta.operation ?? "oauth_refresh",
        provider: meta.provider,
        connectionId: meta.connectionId !== undefined ? meta.connectionId : parent.connectionId,
        model: meta.model !== undefined ? meta.model : parent.model,
        noLog: meta.noLog === true || parent.noLog,
        background: parent.background,
      },
      fn
    );
  }
  return runWithAntigravityDiagnosticContext(
    {
      operation: meta.operation ?? "oauth_refresh",
      provider: meta.provider,
      connectionId: meta.connectionId ?? null,
      model: meta.model ?? null,
      noLog: meta.noLog === true,
      background: true,
      newLogicalRequest: true,
    },
    fn
  );
}

/**
 * Explicit standalone background operation: it never attaches to an enclosing client
 * request's logical id and is always marked `background: true`.
 */
export function runWithAntigravityBackgroundContext<T>(
  meta: AntigravityRefreshContextMeta = {},
  fn: () => T
): T {
  if (meta.provider && !isAntigravityProvider(meta.provider)) return fn();
  return runWithAntigravityDiagnosticContext(
    {
      operation: meta.operation ?? "oauth_refresh",
      provider: meta.provider ?? "antigravity",
      connectionId: meta.connectionId ?? null,
      model: meta.model ?? null,
      noLog: meta.noLog === true,
      background: true,
      newLogicalRequest: true,
    },
    fn
  );
}

export function runWithAntigravitySendMeta<T>(meta: SendMeta | null | undefined, fn: () => T): T {
  if (!meta) return fn();
  const parent = state.sendMeta.getStore();
  const merged: SendMeta = { ...(parent ?? {}) };
  if (meta.retryReason !== undefined) merged.retryReason = meta.retryReason;
  if (meta.operation !== undefined) merged.operation = meta.operation;
  if (meta.connectionId !== undefined) merged.connectionId = meta.connectionId;
  if (meta.model !== undefined) merged.model = meta.model;
  if (meta.provider !== undefined) merged.provider = meta.provider;
  return state.sendMeta.run(merged, fn);
}

function recordWithNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function headersToRecord(headers: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      result[key.toLowerCase()] = value;
    });
    return result;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (Array.isArray(entry) && entry.length >= 2) {
        result[String(entry[0]).toLowerCase()] = String(entry[1]);
      }
    }
    return result;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (value !== undefined && value !== null) result[key.toLowerCase()] = String(value);
    }
  }
  return result;
}

function getInputUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof Request !== "undefined" && input instanceof Request) return input.url;
  return String(input);
}

function getInputMethod(input: RequestInfo | URL, init?: RequestInit): string {
  const method =
    init?.method ||
    (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
  return String(method || "GET").toUpperCase();
}

function getInputSignal(input: RequestInfo | URL, init?: RequestInit): AbortSignal | null {
  if (init?.signal instanceof AbortSignal) return init.signal;
  if (typeof Request !== "undefined" && input instanceof Request && input.signal) {
    return input.signal;
  }
  return null;
}

function getInputHeaders(input: RequestInfo | URL, init?: RequestInit): Record<string, string> {
  const merged = new Headers();
  if (typeof Request !== "undefined" && input instanceof Request) {
    input.headers.forEach((value, key) => merged.set(key, value));
  }
  if (init?.headers) {
    const extra = new Headers(init.headers);
    extra.forEach((value, key) => merged.set(key, value));
  }
  return headersToRecord(merged);
}

function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: value.length > 0 };
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  let out = Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
  out = out.replace(/\uFFFD+$/g, "");
  return { text: out, truncated: true };
}

type BodySnapshot = {
  value: string | null;
  bytes: number | null;
  truncated: boolean;
  status: AntigravityHttpRequestBodyStatus;
  reason: AntigravityHttpRequestBodyReason | null;
  encoding: AntigravityHttpRequestBodyEncoding | null;
  capture: AntigravityHttpRequestBodyCapture | null;
};

/**
 * Pull-driven capture of a streamed request body. The wrapped stream reads the
 * source only when the transport pulls, so sending starts immediately and the
 * source keeps its original backpressure. Once the capture limit is reached the
 * stream keeps passing data through while only counting the remaining bytes.
 */
type StreamingBodyCapture = {
  initialSnapshot: BodySnapshot;
  replacementBody: ReadableStream<Uint8Array>;
  bindSink(sink: ((snapshot: BodySnapshot) => void) | null): void;
  currentSnapshot(): BodySnapshot | null;
  hasObservedBytes(): boolean;
  isSettled(): boolean;
  finalizeIncomplete(reason: AntigravityHttpRequestBodyReason): void;
};

type BodyPreparation = {
  snapshot: BodySnapshot;
  /** Replacement body for a streamed init.body; transport reads the source on demand. */
  replacementBody?: BodyInit;
  /** Lazy capture handle for a streamed body (init.body or Request). */
  streamingBody?: StreamingBodyCapture;
};

type BoundedStreamRead =
  { ok: true; bytes: Uint8Array; totalBytes: number | null; truncated: boolean } | { ok: false };

function notPresentBodySnapshot(): BodySnapshot {
  return {
    value: null,
    bytes: null,
    truncated: false,
    status: "not_present",
    reason: null,
    encoding: null,
    capture: null,
  };
}

function skippedBodySnapshot(): BodySnapshot {
  return {
    value: null,
    bytes: null,
    truncated: false,
    status: "skipped",
    reason: "no_log",
    encoding: null,
    capture: null,
  };
}

function pendingBodySnapshot(): BodySnapshot {
  return {
    value: null,
    bytes: null,
    truncated: false,
    status: "pending",
    reason: null,
    encoding: null,
    capture: null,
  };
}

function isIncompleteBodyStatus(status: AntigravityHttpRequestBodyStatus): boolean {
  return status === "unavailable" || status === "incomplete";
}

function unavailableBodySnapshot(
  reason: AntigravityHttpRequestBodyReason,
  bytes: number | null = null
): BodySnapshot {
  return {
    value: null,
    bytes,
    truncated: false,
    status: "unavailable",
    reason,
    encoding: null,
    capture: null,
  };
}

function snapshotTextBody(text: string, maxBytes: number): BodySnapshot {
  // Snapshot the exact bytes the transport will encode for a string body
  // (lone surrogates are replaced by TextEncoder just like fetch does).
  const bytes = new TextEncoder().encode(text);
  return snapshotBytesBody(bytes, bytes.byteLength, maxBytes);
}

function hasNullByte(bytes: Uint8Array): boolean {
  for (let index = 0; index < bytes.byteLength; index++) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

function decodeUtf8Exact(bytes: Uint8Array): string | null {
  try {
    // ignoreBOM keeps a leading BOM in the decoded text so that encoding it
    // back reproduces the exact original bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Store a body prefix without ever silently changing its bytes.
 *
 * Valid UTF-8 without NUL bytes is stored as text (`utf8`); everything else
 * (invalid UTF-8, NUL bytes, arbitrary binary) is stored as base64 of the exact
 * captured prefix. Limits are measured on the stored representation: if the
 * base64 form would not fit into maxBytes, the raw prefix is reduced to the
 * largest exact base64 prefix that fits. `bytes` always reports the total body
 * size when it is known and `null` when it is not.
 */
function snapshotBytesBody(
  bytes: Uint8Array,
  totalBytes: number | null,
  maxBytes: number,
  forceTruncated = false,
  capture: AntigravityHttpRequestBodyCapture = "exact"
): BodySnapshot {
  const limit = Math.max(0, maxBytes);
  let prefix = bytes.byteLength > limit ? bytes.subarray(0, limit) : bytes;
  let truncated =
    forceTruncated || bytes.byteLength > limit || (totalBytes !== null && totalBytes > limit);
  const utf8Text = hasNullByte(prefix) ? null : decodeUtf8Exact(prefix);
  let encoding: AntigravityHttpRequestBodyEncoding;
  let value: string;
  if (utf8Text !== null) {
    encoding = "utf8";
    value = utf8Text;
  } else {
    encoding = "base64";
    const maxRawForBase64 = Math.floor(limit / 4) * 3;
    if (prefix.byteLength > maxRawForBase64) {
      prefix = prefix.subarray(0, maxRawForBase64);
      truncated = true;
    }
    value = Buffer.from(prefix).toString("base64");
  }
  const bytesValue = totalBytes !== null ? totalBytes : truncated ? null : prefix.byteLength;
  return {
    value,
    bytes: bytesValue,
    truncated,
    status: truncated ? "truncated" : "captured",
    reason: truncated ? "max_record_bytes" : null,
    encoding,
    capture,
  };
}

function declaredContentLength(headers: Record<string, string>): number | null {
  const raw = headers["content-length"];
  if (!raw) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isReadableStreamBody(body: unknown): body is ReadableStream<Uint8Array> {
  if (!body || typeof body !== "object") return false;
  const candidate = body as { getReader?: unknown };
  return typeof candidate.getReader === "function";
}

function isRequestInput(input: RequestInfo | URL): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

function abortReasonForSignal(signal: AbortSignal | null): unknown {
  if (!signal) return undefined;
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/**
 * Read at most maxBytes from an in-memory-ish stream (currently only the
 * serialized FormData copy). Streamed request bodies are never pre-read: they
 * are captured by createStreamingBodyCapture as the transport pulls them.
 */
async function readStreamBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<BoundedStreamRead> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = stream.getReader();
  } catch {
    return { ok: false };
  }
  const chunks: Uint8Array[] = [];
  let captured = 0;
  let observed = 0;
  let truncated = false;
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike);
      observed += chunk.byteLength;
      if (captured < maxBytes && chunk.byteLength > 0) {
        const take = Math.min(chunk.byteLength, maxBytes - captured);
        chunks.push(chunk.slice(0, take));
        captured += take;
      }
      if (observed > maxBytes) {
        truncated = true;
        break;
      }
    }
  } catch {
    try {
      void reader.cancel().catch(() => {});
    } catch {
      /* stream cleanup is best effort */
    }
    try {
      reader.releaseLock();
    } catch {
      /* stream cleanup is best effort */
    }
    return { ok: false };
  }
  try {
    if (truncated) void reader.cancel().catch(() => {});
    reader.releaseLock();
  } catch {
    /* stream cleanup is best effort */
  }
  const bytes = new Uint8Array(captured);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    ok: true,
    bytes,
    totalBytes: truncated || !completed ? null : observed,
    truncated,
  };
}

/**
 * Wrap a streamed request body with a pull-driven pass-through capture.
 *
 * Nothing is read from the source until the transport pulls from the wrapped
 * stream. Chunks are forwarded unchanged (same order, same boundaries), the
 * prefix within maxBytes is retained and the total byte count keeps advancing
 * after the capture limit. There is no teeing, no background reader and no
 * unbounded buffer; backpressure is the wrapped stream's own backpressure.
 */
function createStreamingBodyCapture(
  source: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal | null
): StreamingBodyCapture | null {
  if (source.locked) return null;
  const limit = Math.max(0, maxBytes);
  const chunks: Uint8Array[] = [];
  let captured = 0;
  let observed = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let readerLocked = false;
  let cancelRequested = false;
  let settled: BodySnapshot | null = null;
  let sink: ((snapshot: BodySnapshot) => void) | null = null;
  const ensureReader = (): ReadableStreamDefaultReader<Uint8Array> => {
    if (!reader) {
      reader = source.getReader();
      readerLocked = true;
    }
    return reader;
  };

  const releaseReader = (): void => {
    if (!reader || !readerLocked) return;
    readerLocked = false;
    try {
      reader.releaseLock();
    } catch {
      /* source may still have a pending read; best effort */
    }
  };

  const cancelSource = (reason?: unknown): void => {
    const current = reader;
    if (!current || cancelRequested) return;
    cancelRequested = true;
    try {
      const pending = current.cancel(reason);
      void Promise.resolve(pending)
        .catch(() => {})
        .finally(() => {
          try {
            current.releaseLock();
          } catch {
            /* ignore */
          }
        });
    } catch {
      /* cancellation is best effort */
    }
  };

  const combinePrefix = (): Uint8Array => {
    const bytes = new Uint8Array(captured);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  };

  const snapshotComplete = (): BodySnapshot => {
    const truncated = observed > limit;
    return snapshotBytesBody(combinePrefix(), observed, limit, truncated, "exact");
  };

  const snapshotIncomplete = (reason: AntigravityHttpRequestBodyReason): BodySnapshot => {
    if (captured === 0) {
      return {
        value: null,
        bytes: null,
        truncated: false,
        status: "incomplete",
        reason,
        encoding: null,
        capture: null,
      };
    }
    const truncated = observed > limit;
    const snapshot = snapshotBytesBody(combinePrefix(), null, limit, truncated, "exact");
    return {
      ...snapshot,
      // The total length is unknown once the source was not read to the end.
      bytes: null,
      truncated: snapshot.truncated || truncated,
      status: "incomplete",
      reason,
    };
  };

  const persist = (snapshot: BodySnapshot): void => {
    if (!sink) return;
    try {
      sink(snapshot);
    } catch {
      /* diagnostics are fail-open */
    }
  };

  const settle = (snapshot: BodySnapshot): void => {
    if (settled) return;
    settled = snapshot;
    persist(snapshot);
  };

  const recordChunk = (value: unknown): void => {
    let view: Uint8Array | null = null;
    if (value instanceof Uint8Array) view = value;
    else if (ArrayBuffer.isView(value)) {
      view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    } else if (value instanceof ArrayBuffer) view = new Uint8Array(value);
    if (!view) return;
    observed += view.byteLength;
    if (captured < limit && view.byteLength > 0) {
      const take = Math.min(view.byteLength, limit - captured);
      chunks.push(view.slice(0, take));
      captured += take;
    }
  };

  const replacementBody = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (settled) {
          controller.close();
          return;
        }
        let current: ReadableStreamDefaultReader<Uint8Array>;
        try {
          current = ensureReader();
        } catch (error) {
          const snapshot = snapshotIncomplete("stream_error");
          settle(snapshot);
          controller.error(error);
          return;
        }

        let abortedBySignal = false;
        let removeAbortListener: (() => void) | null = null;
        let abortPromise: Promise<never> | null = null;
        if (signal && !signal.aborted) {
          let abortReject: ((reason: unknown) => void) | null = null;
          abortPromise = new Promise<never>((_, reject) => {
            abortReject = reject;
          });
          const onAbort = () => {
            abortedBySignal = true;
            abortReject?.(abortReasonForSignal(signal));
          };
          signal.addEventListener("abort", onAbort, { once: true });
          removeAbortListener = () => signal.removeEventListener("abort", onAbort);
          abortPromise.catch(() => {});
        }

        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          const readPromise = current.read();
          result = abortPromise
            ? await Promise.race([readPromise, abortPromise])
            : await readPromise;
        } catch (error) {
          if (removeAbortListener) removeAbortListener();
          if (settled) {
            controller.close();
            return;
          }
          if (abortedBySignal) {
            settle(snapshotIncomplete("stream_cancelled"));
            cancelSource(error);
          } else {
            settle(snapshotIncomplete("stream_error"));
            cancelSource(error);
          }
          controller.error(error);
          return;
        }
        if (removeAbortListener) removeAbortListener();
        if (settled) {
          controller.close();
          return;
        }
        if (result.done) {
          settle(snapshotComplete());
          releaseReader();
          controller.close();
          return;
        }
        if (result.value === undefined || result.value === null) {
          controller.close();
          return;
        }
        recordChunk(result.value);
        controller.enqueue(result.value);
      },
      cancel(reason) {
        settle(snapshotIncomplete("stream_cancelled"));
        cancelSource(reason);
        return Promise.resolve();
      },
    },
    // High-water mark 0 keeps the wrapper strictly pull-driven: creating it
    // must not start reading the source before the transport asks for data.
    { highWaterMark: 0 }
  );

  return {
    initialSnapshot: pendingBodySnapshot(),
    replacementBody,
    bindSink(nextSink) {
      sink = nextSink;
      if (settled && sink) persist(settled);
    },
    currentSnapshot() {
      return settled;
    },
    hasObservedBytes() {
      return observed > 0;
    },
    isSettled() {
      return settled !== null;
    },
    finalizeIncomplete(reason) {
      if (settled) return;
      settle(snapshotIncomplete(reason));
      cancelSource();
    },
  };
}

async function snapshotBlobBody(blob: Blob, maxBytes: number): Promise<BodySnapshot> {
  const totalBytes = blob.size;
  try {
    const slice = blob.slice(0, Math.min(totalBytes, maxBytes));
    const buffer = await slice.arrayBuffer();
    return snapshotBytesBody(new Uint8Array(buffer), totalBytes, maxBytes, totalBytes > maxBytes);
  } catch {
    return unavailableBodySnapshot("body_read_failed", totalBytes);
  }
}

async function snapshotFormDataBody(formData: FormData, maxBytes: number): Promise<BodySnapshot> {
  let response: Response;
  try {
    // The standard multipart serializer; the FormData itself is left untouched.
    // The boundary and part headers may differ from the multipart the transport
    // serializes for the real send, so this copy is marked `reconstructed`.
    response = new Response(formData);
  } catch {
    return unavailableBodySnapshot("body_serialization_failed");
  }
  if (!response.body) return snapshotTextBody("", maxBytes);
  const read = await readStreamBounded(response.body, maxBytes);
  if (!read.ok) return unavailableBodySnapshot("body_serialization_failed");
  return snapshotBytesBody(read.bytes, read.totalBytes, maxBytes, read.truncated, "reconstructed");
}

async function snapshotBodyValue(
  body: unknown,
  maxBytes: number,
  declaredBytes: number | null
): Promise<BodySnapshot> {
  if (body === undefined || body === null) return notPresentBodySnapshot();
  if (typeof body === "string") return snapshotTextBody(body, maxBytes);
  if (body instanceof URLSearchParams) return snapshotTextBody(body.toString(), maxBytes);
  if (body instanceof ArrayBuffer) {
    const bytes = new Uint8Array(body);
    return snapshotBytesBody(bytes, bytes.byteLength, maxBytes);
  }
  if (ArrayBuffer.isView(body)) {
    const view = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return snapshotBytesBody(view, view.byteLength, maxBytes);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return snapshotBlobBody(body, maxBytes);
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return snapshotFormDataBody(body, maxBytes);
  }
  return unavailableBodySnapshot("unsupported_body_type", declaredBytes);
}

function prepareStreamBody(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal | null,
  declaredBytes: number | null
): BodyPreparation {
  const capture = createStreamingBodyCapture(stream, maxBytes, signal);
  if (!capture) {
    // A locked/detached stream cannot be observed without breaking the send.
    return { snapshot: unavailableBodySnapshot("body_read_failed", declaredBytes) };
  }
  return {
    snapshot: capture.initialSnapshot,
    replacementBody: capture.replacementBody as unknown as BodyInit,
    streamingBody: capture,
  };
}

async function prepareBodyValue(
  body: unknown,
  maxBytes: number,
  declaredBytes: number | null,
  signal: AbortSignal | null
): Promise<BodyPreparation> {
  if (!isReadableStreamBody(body)) {
    return { snapshot: await snapshotBodyValue(body, maxBytes, declaredBytes) };
  }
  return prepareStreamBody(body, maxBytes, signal, declaredBytes);
}

type PreparedRequestBody = {
  snapshot: BodySnapshot;
  replacementRequest?: Request;
  streamingBody?: StreamingBodyCapture;
};

async function prepareRequestBody(
  request: Request,
  headers: Record<string, string>,
  maxBytes: number,
  signal: AbortSignal | null,
  init: RequestInit | undefined
): Promise<PreparedRequestBody> {
  const declaredBytes = declaredContentLength(headers);
  if (request.body === null) return { snapshot: notPresentBodySnapshot() };
  if (request.bodyUsed) {
    return { snapshot: unavailableBodySnapshot("request_body_used", declaredBytes) };
  }
  const capture = createStreamingBodyCapture(request.body, maxBytes, signal);
  if (!capture) {
    return { snapshot: unavailableBodySnapshot("body_read_failed", declaredBytes) };
  }
  let replacementRequest: Request;
  try {
    const overrides: RequestInit & { duplex?: "half" } = {
      ...(init ?? {}),
      body: capture.replacementBody as unknown as BodyInit,
      duplex: "half",
    };
    replacementRequest = new Request(request, overrides);
  } catch {
    capture.finalizeIncomplete("body_read_failed");
    return { snapshot: unavailableBodySnapshot("body_read_failed", declaredBytes) };
  }
  return {
    snapshot: capture.initialSnapshot,
    replacementRequest,
    streamingBody: capture,
  };
}

type PreparedRequestSnapshot = {
  snapshot: RequestSnapshot;
  fetchInput: RequestInfo | URL;
  fetchInit: RequestInit | undefined;
  streamingBody?: StreamingBodyCapture;
};

async function prepareRequestSnapshot(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  config: AntigravityHttpDiagnosticsCaptureConfig,
  skipBody: boolean,
  signal: AbortSignal | null
): Promise<PreparedRequestSnapshot> {
  const url = getInputUrl(input);
  const method = getInputMethod(input, init);
  const headers = getInputHeaders(input, init);
  let fetchInput: RequestInfo | URL = input;
  let fetchInit: RequestInit | undefined = init;
  let bodySnapshot: BodySnapshot;
  let streamingBody: StreamingBodyCapture | undefined;
  if (skipBody) {
    // noLog: never wrap, tee or read the body for diagnostics.
    bodySnapshot = skippedBodySnapshot();
  } else if (init?.body !== undefined && init?.body !== null) {
    const prepared = await prepareBodyValue(
      init.body,
      config.maxRecordBytes,
      declaredContentLength(headers),
      signal
    );
    bodySnapshot = prepared.snapshot;
    streamingBody = prepared.streamingBody;
    if (prepared.replacementBody !== undefined) {
      fetchInit = { ...(init ?? {}), body: prepared.replacementBody };
    }
  } else if (isRequestInput(input)) {
    const prepared = await prepareRequestBody(input, headers, config.maxRecordBytes, signal, init);
    bodySnapshot = prepared.snapshot;
    streamingBody = prepared.streamingBody;
    if (prepared.replacementRequest) {
      // The equivalent Request carries method/url/headers/signal and reads the
      // wrapped body lazily; all init overrides were applied to it.
      fetchInput = prepared.replacementRequest;
      fetchInit = undefined;
    }
  } else {
    bodySnapshot = notPresentBodySnapshot();
  }
  return {
    fetchInput,
    fetchInit,
    streamingBody,
    snapshot: {
      url,
      method,
      headers,
      body: bodySnapshot.value,
      bytes: bodySnapshot.bytes,
      truncated: bodySnapshot.truncated,
      requestBodyStatus: bodySnapshot.status,
      requestBodyReason: bodySnapshot.reason,
      requestBodyEncoding: bodySnapshot.encoding,
      requestBodyCapture: bodySnapshot.capture,
    },
  };
}

async function snapshotPreparedRequest(
  prepared: PreparedAntigravityRequest,
  config: AntigravityHttpDiagnosticsCaptureConfig,
  skipBody: boolean
): Promise<RequestSnapshot> {
  const headers = headersToRecord(prepared.headers);
  const bodySnapshot = skipBody
    ? skippedBodySnapshot()
    : await snapshotBodyValue(prepared.body, config.maxRecordBytes, declaredContentLength(headers));
  return {
    url: prepared.url,
    method: (prepared.method || "GET").toUpperCase(),
    headers,
    body: bodySnapshot.value,
    bytes: bodySnapshot.bytes,
    truncated: bodySnapshot.truncated,
    requestBodyStatus: bodySnapshot.status,
    requestBodyReason: bodySnapshot.reason,
    requestBodyEncoding: bodySnapshot.encoding,
    requestBodyCapture: bodySnapshot.capture,
  };
}

function errorField(error: unknown, key: string): unknown {
  if (!error || typeof error !== "object") return undefined;
  return (error as Record<string, unknown>)[key];
}

function classifySendError(
  error: unknown,
  signal: AbortSignal | null
): { outcome: AntigravityHttpOutcome; error: AntigravityHttpDiagnosticError } {
  const name =
    typeof errorField(error, "name") === "string" ? String(errorField(error, "name")) : null;
  const code =
    typeof errorField(error, "code") === "string" ? String(errorField(error, "code")) : null;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : null;
  const reason = signal?.reason;
  const reasonName =
    typeof errorField(reason, "name") === "string" ? String(errorField(reason, "name")) : null;
  const reasonCode =
    typeof errorField(reason, "code") === "string" ? String(errorField(reason, "code")) : null;
  const lowerCode = `${code ?? ""} ${reasonCode ?? ""}`.toLowerCase();
  const looksTimeout =
    name === "TimeoutError" ||
    reasonName === "TimeoutError" ||
    (reasonCode !== null && reasonCode === "ANTIGRAVITY_PRE_RESPONSE_TIMEOUT") ||
    lowerCode.includes("timeout") ||
    lowerCode.includes("timedout") ||
    lowerCode.includes("etimedout");
  let outcome: AntigravityHttpOutcome;
  if (looksTimeout) outcome = "timeout";
  else if (
    signal?.aborted ||
    name === "AbortError" ||
    reasonName === "AbortError" ||
    code === "ABORT_ERR"
  ) {
    outcome = "cancelled";
  } else {
    outcome = "transport_error";
  }
  const messageFromReason =
    reason instanceof Error ? reason.message : typeof reason === "string" ? reason : null;
  return {
    outcome,
    error: {
      kind: outcome,
      name: name ?? reasonName,
      message: message ?? messageFromReason,
      code: code ?? reasonCode,
    },
  };
}

function isStreamingResponse(response: Response, operation: string): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/event-stream")) return true;
  if (!contentType && operation === "generate" && response.ok) return true;
  return false;
}

function responseHeadersToRecord(response: Response): Record<string, string> {
  const result: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

function preserveResponseMeta(original: Response, wrapped: Response): Response {
  for (const [key, value] of Object.entries({
    url: original.url,
    redirected: original.redirected,
    type: original.type,
  })) {
    if (value === undefined) continue;
    try {
      Object.defineProperty(wrapped, key, { value, configurable: true });
    } catch {
      /* meta preservation is best effort */
    }
  }
  return wrapped;
}

function createSkippedCapture(prepared: {
  recordId: string;
  attemptId: string;
  startedAt: number;
  requestTruncated: boolean;
  requestBodyIncomplete: boolean;
  noLog: boolean;
  status: number | null;
  responseHeaders: Record<string, string> | null;
  streaming: boolean;
  responseTruncated: boolean;
  responseText: string | null;
  fragments: AntigravityHttpDiagnosticFragment[] | null;
  responseBytes: number;
  ended: boolean;
  lastFlushAt: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  maxRecordBytes: number;
  maxFragments: number;
  storedBytes: number;
  signal: AbortSignal | null;
  streamingBody: StreamingBodyCapture | null;
}): ActiveCapture {
  return prepared;
}

function persistResponseHeaders(active: ActiveCapture): void {
  updateAntigravityHttpAttempt(active.attemptId, {
    status: active.status,
    responseHeaders: active.responseHeaders,
    streaming: active.streaming,
    responseTruncated: active.responseTruncated,
  });
}

function persistProgress(active: ActiveCapture): void {
  if (active.ended) return;
  active.lastFlushAt = Date.now();
  updateAntigravityHttpAttempt(active.attemptId, {
    status: active.status,
    responseHeaders: active.responseHeaders,
    responseBody: active.streaming ? null : active.responseText,
    responseFragments: active.streaming ? active.fragments : null,
    responseBytes: active.responseBytes,
    responseTruncated: active.responseTruncated,
    streaming: active.streaming,
    state: "in_progress",
    outcome: active.status !== null && active.status >= 400 ? "http_error" : "success",
  });
}

function clearFlushTimer(active: ActiveCapture): void {
  if (active.flushTimer) {
    clearTimeout(active.flushTimer);
    active.flushTimer = null;
  }
}

function scheduleProgressFlush(active: ActiveCapture): void {
  if (active.ended || active.flushTimer) return;
  const delay = Math.max(0, 1_000 - (Date.now() - active.lastFlushAt));
  active.flushTimer = setTimeout(() => {
    active.flushTimer = null;
    try {
      persistProgress(active);
    } catch {
      /* capture is best effort */
    }
  }, delay);
  active.flushTimer.unref?.();
}

function requestBodyPatchFromSnapshot(
  snapshot: BodySnapshot
): Partial<AntigravityHttpAttemptResponsePatch> {
  return {
    requestBody: snapshot.value,
    requestBytes: snapshot.bytes,
    requestTruncated: snapshot.truncated,
    requestBodyStatus: snapshot.status,
    requestBodyReason: snapshot.reason,
    requestBodyEncoding: snapshot.encoding,
    requestBodyCapture: snapshot.capture,
  };
}

function finalizeCapture(
  active: ActiveCapture,
  result: {
    outcome: AntigravityHttpOutcome;
    state?: AntigravityHttpRecordState;
    error?: AntigravityHttpDiagnosticError | null;
  }
): void {
  if (active.ended) return;
  if (active.streamingBody && !active.streamingBody.isSettled()) {
    const reason: AntigravityHttpRequestBodyReason = active.signal?.aborted
      ? "stream_cancelled"
      : active.status === null && active.streamingBody.hasObservedBytes()
        ? "transport_error"
        : "stream_not_consumed";
    active.streamingBody.finalizeIncomplete(reason);
  }
  const streamSnapshot = active.streamingBody?.currentSnapshot() ?? null;
  if (streamSnapshot) {
    if (streamSnapshot.truncated) active.requestTruncated = true;
    if (isIncompleteBodyStatus(streamSnapshot.status)) active.requestBodyIncomplete = true;
  }
  active.ended = true;
  clearFlushTimer(active);
  const endedAt = Date.now();
  const stateValue: AntigravityHttpRecordState =
    result.state ??
    (active.noLog
      ? "skipped"
      : active.requestTruncated || active.responseTruncated
        ? "truncated"
        : active.requestBodyIncomplete
          ? "incomplete"
          : "complete");
  const patch: AntigravityHttpAttemptResponsePatch = {
    status: active.status,
    responseHeaders: active.noLog ? null : active.responseHeaders,
    responseBody: active.noLog ? null : active.streaming ? null : active.responseText,
    responseFragments: active.noLog ? null : active.streaming ? active.fragments : null,
    responseBytes: active.noLog ? null : active.responseBytes,
    responseTruncated: active.noLog ? false : active.responseTruncated,
    streaming: active.noLog ? false : active.streaming,
    endedAt,
    durationMs: Math.max(0, endedAt - active.startedAt),
    error: active.noLog ? null : (result.error ?? null),
    state: stateValue,
    outcome: result.outcome,
    requestTruncated: active.requestTruncated,
    ...(streamSnapshot && !active.noLog ? requestBodyPatchFromSnapshot(streamSnapshot) : {}),
  };
  updateAntigravityHttpAttempt(active.attemptId, patch);
  if (active.streamingBody) {
    active.streamingBody.bindSink(null);
    active.streamingBody = null;
  }
  // Release collected payloads once persisted; nothing should pin a large body/stream.
  active.responseText = null;
  active.fragments = null;
  active.responseHeaders = null;
  active.signal = null;
}

function appendTextChunk(
  active: ActiveCapture,
  decoder: TextDecoder,
  chunk: Uint8Array,
  final: boolean,
  seq: number
): number {
  let text = decoder.decode(chunk, { stream: !final });
  if (final) text += decoder.decode();
  if (!text) return seq;
  const chunkBytes = Buffer.byteLength(text, "utf8");
  active.responseBytes += chunk.byteLength;
  if (active.responseTruncated) return seq;

  const remaining = active.maxRecordBytes - active.storedBytes;
  if (remaining <= 0) {
    active.responseTruncated = true;
    return seq;
  }
  let storedText = text;
  if (chunkBytes > remaining) {
    const capped = truncateUtf8(text, remaining);
    storedText = capped.text;
    active.responseTruncated = true;
  }
  if (storedText) {
    active.storedBytes += Buffer.byteLength(storedText, "utf8");
    if (active.streaming) {
      if (!active.fragments) active.fragments = [];
      const nextSeq = seq + 1;
      active.fragments.push({
        seq: nextSeq,
        atMs: Math.max(0, Date.now() - active.startedAt),
        bytes: Buffer.byteLength(storedText, "utf8"),
        data: storedText,
      });
      seq = nextSeq;
      if (active.fragments.length >= active.maxFragments) {
        active.responseTruncated = true;
      }
    } else {
      active.responseText = (active.responseText ?? "") + storedText;
    }
  }
  return seq;
}

function wrapResponseBody(
  response: Response,
  active: ActiveCapture,
  signal: AbortSignal | null
): Response {
  const originalBody = response.body;
  if (!originalBody) return response;
  const reader = originalBody.getReader();
  const decoder = new TextDecoder();
  let seq = 0;
  let finished = false;

  const finalizeStream = (
    outcome: AntigravityHttpOutcome,
    error?: AntigravityHttpDiagnosticError | null
  ) => {
    if (finished) return;
    finished = true;
    if (!active.ended) {
      try {
        if (outcome === "success" || outcome === "http_error") {
          seq = appendTextChunk(active, decoder, new Uint8Array(0), true, seq);
        }
      } catch {
        /* best effort */
      }
      finalizeCapture(active, {
        outcome,
        error: error ?? null,
        state:
          outcome === "success" || outcome === "http_error"
            ? undefined
            : active.responseTruncated || active.requestTruncated
              ? "truncated"
              : "incomplete",
      });
    }
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (finished) return;
        if (done) {
          finalizeStream(active.status !== null && active.status >= 400 ? "http_error" : "success");
          controller.close();
          return;
        }
        if (value) {
          controller.enqueue(value);
          // Always account total bytes; the stored copy stops at the configured limits.
          if (active.responseTruncated) {
            active.responseBytes += value.byteLength;
          } else {
            seq = appendTextChunk(active, decoder, value, false, seq);
          }
          scheduleProgressFlush(active);
        }
      } catch (error) {
        if (finished) return;
        const classified = classifySendError(error, signal);
        finalizeStream(classified.outcome, classified.error);
        controller.error(error);
      }
    },
    cancel(reason) {
      try {
        if (signal?.aborted) {
          const classified = classifySendError(signal.reason ?? reason, signal);
          finalizeStream(classified.outcome, classified.error);
        } else {
          const name =
            typeof errorField(reason, "name") === "string"
              ? String(errorField(reason, "name"))
              : null;
          const code =
            typeof errorField(reason, "code") === "string"
              ? String(errorField(reason, "code"))
              : null;
          const message =
            reason instanceof Error ? reason.message : typeof reason === "string" ? reason : null;
          finalizeStream("cancelled", {
            kind: "cancelled",
            name: name ?? "AbortError",
            message,
            code,
          });
        }
      } finally {
        void reader
          .cancel(reason)
          .catch(() => {})
          .finally(() => {
            try {
              reader.releaseLock();
            } catch {
              /* ignore */
            }
          });
      }
      return Promise.resolve();
    },
  });

  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  preserveResponseMeta(response, wrapped);
  return wrapped;
}

function resolveSendState(
  options: AntigravitySendOptions | undefined,
  sendMeta: SendMeta | undefined
): AntigravityDiagnosticState {
  const existing = state.capture.getStore();
  const provider = recordWithNonEmpty(
    options?.provider ?? sendMeta?.provider ?? existing?.provider
  );
  const connectionId =
    options?.connectionId ?? sendMeta?.connectionId ?? existing?.connectionId ?? null;
  const model = options?.model ?? sendMeta?.model ?? existing?.model ?? null;
  const operation = options?.operation ?? sendMeta?.operation ?? existing?.operation ?? "other";
  const noLog =
    existing?.noLog === true || options?.noLog === true || currentCaptureNoLog() === true;
  if (existing) {
    return {
      ...existing,
      provider: provider ?? existing.provider,
      connectionId,
      model,
      operation,
      noLog,
    };
  }

  return {
    logicalId: randomUUID(),
    operation,
    provider: provider ?? "antigravity",
    connectionId,
    model,
    background: options?.background ?? true,
    noLog,
    runtime: createAntigravityDiagnosticRuntime(),
  };
}

function inferRetryReason(
  runtime: AntigravityDiagnosticRuntime,
  logicalId: string,
  operation: string,
  url: string,
  transport: string
): string | null {
  const last = runtime.last;
  if (!last || last.logicalId !== logicalId || last.operation !== operation) return null;
  if (last.url !== url) {
    return last.transport !== transport ? "endpoint_and_transport_fallback" : "endpoint_fallback";
  }
  if (last.transport !== transport) return "transport_fallback";
  return "retry";
}

export async function sendWithAntigravityDiagnostics(
  fetchImpl: AntigravityFetchLike,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: AntigravitySendOptions = {}
): Promise<Response> {
  const config = getAntigravityHttpDiagnosticsCaptureConfig();
  if (!config) return fetchImpl(input, init);
  const sendMeta = state.sendMeta.getStore();
  const context = resolveSendState(options, sendMeta);
  if (!isAntigravityProvider(context.provider)) return fetchImpl(input, init);
  const connectionId = context.connectionId;
  if (config.connectionIds && (!connectionId || !config.connectionIds.includes(connectionId))) {
    return fetchImpl(input, init);
  }

  const skipContent = context.noLog;
  const signal = options.signal ?? options.preparedRequest?.signal ?? getInputSignal(input, init);
  let request: RequestSnapshot;
  let fetchInput: RequestInfo | URL = input;
  let fetchInit: RequestInit | undefined = init;
  let streamingBody: StreamingBodyCapture | undefined;
  if (options.preparedRequest) {
    request = await snapshotPreparedRequest(options.preparedRequest, config, skipContent);
  } else {
    const prepared = await prepareRequestSnapshot(input, init, config, skipContent, signal);
    request = prepared.snapshot;
    fetchInput = prepared.fetchInput;
    fetchInit = prepared.fetchInit;
    streamingBody = prepared.streamingBody;
  }

  const operation = normalizeAntigravityOperation(
    options.operation ?? context.operation,
    request.url
  );
  const transport = options.transport ?? "node_fetch";
  const observationPoint = options.observationPoint ?? "application_before_transport";
  const runtime = context.runtime;
  const retryReason =
    recordWithNonEmpty(options.retryReason ?? sendMeta?.retryReason) ??
    inferRetryReason(runtime, context.logicalId, operation, request.url, transport);
  const attemptNumber = ++runtime.attempts;
  runtime.last = {
    logicalId: context.logicalId,
    operation,
    url: request.url,
    transport,
  };
  const recordId = randomUUID();
  const attemptId = randomUUID();
  const startedAt = Date.now();
  const insertOk = insertAntigravityHttpAttempt({
    id: recordId,
    attemptId,
    logicalId: context.logicalId,
    attemptNumber,
    operation,
    provider: context.provider,
    connectionId,
    model: context.model,
    background: context.background,
    retryReason,
    startedAt,
    method: request.method,
    url: skipContent ? null : request.url,
    requestHeaders: skipContent ? null : request.headers,
    requestBody: skipContent ? null : request.body,
    requestBytes: skipContent ? null : request.bytes,
    requestTruncated: skipContent ? false : request.truncated,
    requestBodyStatus: skipContent ? "skipped" : request.requestBodyStatus,
    requestBodyReason: skipContent ? "no_log" : request.requestBodyReason,
    requestBodyEncoding: skipContent ? null : request.requestBodyEncoding,
    requestBodyCapture: skipContent ? null : request.requestBodyCapture,
    observationPoint,
    transport,
    noLog: skipContent,
    state: skipContent ? "skipped" : "in_progress",
    outcome: "in_progress",
  });
  if (!insertOk) {
    return fetchImpl(fetchInput, fetchInit);
  }

  const active = createSkippedCapture({
    recordId,
    attemptId,
    startedAt,
    requestTruncated: skipContent ? false : request.truncated,
    requestBodyIncomplete: !skipContent && isIncompleteBodyStatus(request.requestBodyStatus),
    noLog: skipContent,
    status: null,
    responseHeaders: null,
    streaming: false,
    responseTruncated: false,
    responseText: null,
    fragments: null,
    responseBytes: 0,
    ended: false,
    lastFlushAt: Date.now(),
    flushTimer: null,
    maxRecordBytes: config.maxRecordBytes,
    maxFragments: config.maxStreamFragments,
    storedBytes: 0,
    signal,
    streamingBody: streamingBody ?? null,
  });

  if (streamingBody) {
    streamingBody.bindSink((snapshot) => {
      if (snapshot.truncated) active.requestTruncated = true;
      active.requestBodyIncomplete = isIncompleteBodyStatus(snapshot.status);
      try {
        updateAntigravityHttpAttempt(attemptId, requestBodyPatchFromSnapshot(snapshot));
      } catch {
        /* diagnostics are fail-open */
      }
    });
  }

  let response: Response;
  try {
    response = await fetchImpl(fetchInput, fetchInit);
  } catch (error) {
    const classified = classifySendError(error, signal);
    finalizeCapture(active, { outcome: classified.outcome, error: classified.error });
    throw error;
  }

  if (active.noLog) {
    active.status = response.status;
    finalizeCapture(active, {
      outcome: response.status >= 400 ? "http_error" : "success",
      state: "skipped",
      error: null,
    });
    return response;
  }

  active.status = response.status;
  active.responseHeaders = responseHeadersToRecord(response);
  active.streaming = isStreamingResponse(response, operation);

  if (!response.body) {
    finalizeCapture(active, {
      outcome: active.status >= 400 ? "http_error" : "success",
    });
    return response;
  }

  try {
    persistResponseHeaders(active);
  } catch {
    /* capture is best effort */
  }
  const wrapped = wrapResponseBody(response, active, signal);
  return wrapped;
}

type MarkedFetch = AntigravityFetchLike & { [INSTRUMENTED_FETCH]?: true };

export function isAntigravityInstrumentedFetch(fetchImpl: unknown): boolean {
  return Boolean(
    fetchImpl &&
    (typeof fetchImpl === "function" || typeof fetchImpl === "object") &&
    (fetchImpl as MarkedFetch)[INSTRUMENTED_FETCH] === true
  );
}

export function markAntigravityInstrumentedFetch<T extends AntigravityFetchLike>(fetchImpl: T): T {
  try {
    Object.defineProperty(fetchImpl, INSTRUMENTED_FETCH, {
      value: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    /* marking is advisory; duplicate wrapping is still safe */
  }
  return fetchImpl;
}

export function ensureAntigravityDiagnosticFetch(
  fetchImpl: AntigravityFetchLike = fetch,
  options: AntigravitySendOptions = {}
): AntigravityFetchLike {
  if (isAntigravityInstrumentedFetch(fetchImpl)) return fetchImpl;
  const wrapped: AntigravityFetchLike = (input, init) =>
    sendWithAntigravityDiagnostics(fetchImpl, input, init, options);
  return markAntigravityInstrumentedFetch(wrapped);
}

export function isAntigravityDiagnosticsEnabledForSend(): boolean {
  return getAntigravityHttpDiagnosticsCaptureConfig() !== null;
}
