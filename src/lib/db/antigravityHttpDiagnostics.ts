/**
 * DB module: opt-in diagnostic journal of physical Antigravity HTTP sends.
 *
 * Disabled by default. One row per physical send; retries share `logical_id`.
 * The journal may contain live credentials (owner-approved full diagnostic
 * mode), so access goes only through the management-authenticated API under
 * /api/diagnostics/antigravity-http. Nothing here writes payloads to the
 * application log.
 */
import type { SqliteAdapter } from "./adapters/types";
import { looksEncrypted } from "./encryption";
import {
  AntigravityHttpDiagnosticsContentUnavailableError,
  AntigravityHttpDiagnosticsEncryptionRequiredError,
  SENSITIVE_CONTENT_COLUMNS,
  assertDiagnosticsEncryptionAvailable,
  checkpointAntigravityHttpDiagnosticsStorage,
  decryptDiagnosticContentRow,
  diagnosticsEncryptionAvailable,
  encryptDiagnosticContent,
  encryptDiagnosticContentRow,
  getAntigravityHttpDiagnosticsStorage,
  getExistingAntigravityHttpDiagnosticsStorage,
  type AntigravityHttpDiagnosticsContentErrorCode,
  type EncryptedContentValues,
  type SensitiveContentColumn,
} from "./antigravityHttpDiagnosticsStorage";

export {
  AntigravityHttpDiagnosticsContentUnavailableError,
  AntigravityHttpDiagnosticsEncryptionRequiredError,
  type AntigravityHttpDiagnosticsContentErrorCode,
};

export const ANTIGRAVITY_HTTP_DIAGNOSTICS_FORMAT_VERSION = 1;

export const ANTIGRAVITY_HTTP_OPERATIONS = [
  "generate",
  "image_generation",
  "oauth_refresh",
  "oauth_token_exchange",
  "oauth_import",
  "oauth_userinfo",
  "load_code_assist",
  "onboard_user",
  "fetch_available_models",
  "models_discovery",
  "retrieve_user_quota",
  "retrieve_user_quota_summary",
  "connection_test",
  "credits_check",
  "version_feed",
  "other",
] as const;
export type AntigravityHttpOperation = (typeof ANTIGRAVITY_HTTP_OPERATIONS)[number];

export const ANTIGRAVITY_HTTP_RECORD_STATES = [
  "in_progress",
  "complete",
  "truncated",
  "skipped",
  "incomplete",
] as const;
export type AntigravityHttpRecordState = (typeof ANTIGRAVITY_HTTP_RECORD_STATES)[number];

/**
 * Completeness of the stored request body. `unavailable` is never combined
 * with record state `complete`: the record is `incomplete` even if the HTTP
 * response succeeded, because the request body could not be captured safely.
 */
export const ANTIGRAVITY_HTTP_REQUEST_BODY_STATUSES = [
  "pending",
  "captured",
  "truncated",
  "not_present",
  "unavailable",
  "incomplete",
  "skipped",
] as const;
export type AntigravityHttpRequestBodyStatus =
  (typeof ANTIGRAVITY_HTTP_REQUEST_BODY_STATUSES)[number];

export const ANTIGRAVITY_HTTP_REQUEST_BODY_REASONS = [
  "no_log",
  "max_record_bytes",
  "request_body_used",
  "unsupported_body_type",
  "body_read_failed",
  "body_serialization_failed",
  "legacy_not_recorded",
  "stream_error",
  "stream_cancelled",
  "stream_not_consumed",
  "transport_error",
] as const;
export type AntigravityHttpRequestBodyReason =
  (typeof ANTIGRAVITY_HTTP_REQUEST_BODY_REASONS)[number];

/**
 * How `requestBody` stores the observed bytes. `utf8` is valid UTF-8 text
 * (without NUL bytes) that encodes back to the exact bytes; `base64` is the
 * exact captured byte prefix for everything else. `null` when no body is
 * stored (not present, unavailable, skipped).
 */
export const ANTIGRAVITY_HTTP_REQUEST_BODY_ENCODINGS = ["utf8", "base64"] as const;
export type AntigravityHttpRequestBodyEncoding =
  (typeof ANTIGRAVITY_HTTP_REQUEST_BODY_ENCODINGS)[number];

/**
 * How faithfully `requestBody` represents what the transport received:
 * `exact` — exact bytes of the body (or its exact prefix, see status),
 * `reconstructed` — a fresh serialization (FormData/multipart) whose boundary
 * and headers may differ from the actual send,
 * `legacy` — a row written before byte-exact capture existed; stored as text
 * with unknown fidelity (lossy UTF-8 replacement may have happened).
 */
export const ANTIGRAVITY_HTTP_REQUEST_BODY_CAPTURES = ["exact", "reconstructed", "legacy"] as const;
export type AntigravityHttpRequestBodyCapture =
  (typeof ANTIGRAVITY_HTTP_REQUEST_BODY_CAPTURES)[number];

export const ANTIGRAVITY_HTTP_OUTCOMES = [
  "in_progress",
  "success",
  "http_error",
  "transport_error",
  "timeout",
  "cancelled",
  "incomplete",
] as const;
export type AntigravityHttpOutcome = (typeof ANTIGRAVITY_HTTP_OUTCOMES)[number];

export const ANTIGRAVITY_HTTP_OBSERVATION_POINTS = [
  "application_before_transport",
  "transport_bridge_request",
] as const;
export type AntigravityHttpObservationPoint = (typeof ANTIGRAVITY_HTTP_OBSERVATION_POINTS)[number];

export const ANTIGRAVITY_HTTP_TRANSPORTS = [
  "node_fetch",
  "antigravity_go_tls",
  "injected_fetch",
] as const;
export type AntigravityHttpTransport = (typeof ANTIGRAVITY_HTTP_TRANSPORTS)[number];

export const DEFAULT_ANTIGRAVITY_HTTP_LIMITS = {
  maxRecordBytes: 1_048_576,
  maxTotalBytes: 52_428_800,
  maxRecords: 2_000,
  retentionMs: 86_400_000,
  maxStreamFragments: 500,
} as const;

export const ANTIGRAVITY_HTTP_LIMIT_RANGES = {
  maxRecordBytes: { min: 1_024, max: 8_388_608 },
  maxTotalBytes: { min: 1_024, max: 536_870_912 },
  maxRecords: { min: 1, max: 100_000 },
  retentionMs: { min: 60_000, max: 2_592_000_000 },
  maxStreamFragments: { min: 1, max: 10_000 },
  durationMinutes: { min: 1, max: 1_440 },
} as const;

export const DEFAULT_ANTIGRAVITY_DIAGNOSTICS_DURATION_MINUTES = 60;
const STALE_IN_PROGRESS_MS = 5 * 60 * 1000;
const CLEANUP_THROTTLE_MS = 60 * 1000;
const MAX_ERROR_MESSAGE_BYTES = 4_096;
const MAX_LIST_LIMIT = 200;
const MAX_EXPORT_RECORDS = 1_000;

type ContentColumnRow = Pick<RecordRow, SensitiveContentColumn>;

function encryptBoundedRecordContent(record: BoundedRecord): EncryptedContentValues {
  return encryptDiagnosticContentRow({
    url: record.url,
    request_headers_json: record.requestHeaders ? JSON.stringify(record.requestHeaders) : null,
    request_body: record.requestBody,
    response_headers_json: record.responseHeaders ? JSON.stringify(record.responseHeaders) : null,
    response_body: record.responseBody,
    response_fragments_json: record.responseFragments
      ? JSON.stringify(record.responseFragments)
      : null,
    error_json: record.error ? JSON.stringify(record.error) : null,
  });
}

export type AntigravityHttpDiagnosticFragment = {
  seq: number;
  atMs: number;
  bytes: number;
  data: string;
};

export type AntigravityHttpDiagnosticError = {
  kind: string;
  name: string | null;
  message: string | null;
  code: string | null;
};

type ConfigRow = {
  id: number;
  enabled: number;
  enabled_at: number | null;
  disabled_at: number | null;
  expires_at: number | null;
  connection_filter_json: string | null;
  max_record_bytes: number;
  max_total_bytes: number;
  max_records: number;
  retention_ms: number;
  max_stream_fragments: number;
  updated_at: number;
  evicted_count: number;
  dropped_write_count: number;
  last_cleanup_at: number | null;
};

type RecordRow = {
  id: string;
  attempt_id: string;
  logical_id: string;
  attempt_number: number;
  operation: string;
  provider: string;
  connection_id: string | null;
  model: string | null;
  background: number;
  retry_reason: string | null;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  method: string | null;
  url: string | null;
  request_headers_json: string | null;
  request_body: string | null;
  request_bytes: number | null;
  request_truncated: number;
  request_body_status: string;
  request_body_reason: string | null;
  request_body_encoding: string | null;
  request_body_capture: string | null;
  status: number | null;
  response_headers_json: string | null;
  response_body: string | null;
  response_fragments_json: string | null;
  response_bytes: number | null;
  response_truncated: number;
  streaming: number;
  error_json: string | null;
  state: string;
  outcome: string;
  observation_point: string;
  transport: string;
  no_log: number;
  record_bytes: number;
  created_at: number;
  updated_at: number;
};

export type AntigravityHttpDiagnosticsCaptureConfig = {
  maxRecordBytes: number;
  maxTotalBytes: number;
  maxRecords: number;
  retentionMs: number;
  maxStreamFragments: number;
  connectionIds: string[] | null;
};

export type AntigravityHttpDiagnosticsLimits = {
  maxRecordBytes: number;
  maxTotalBytes: number;
  maxRecords: number;
  retentionMs: number;
  maxStreamFragments: number;
};

export type AntigravityHttpDiagnosticsStatus = {
  version: number;
  enabled: boolean;
  active: boolean;
  enabledAt: string | null;
  expiresAt: string | null;
  connectionIds: string[] | null;
  limits: AntigravityHttpDiagnosticsLimits;
  usage: {
    recordCount: number;
    totalBytes: number;
    inProgressCount: number;
    oldestStartedAt: string | null;
    newestStartedAt: string | null;
    byState: Record<string, number>;
    byOperation: Record<string, number>;
  };
  counters: {
    evictedRecords: number;
    droppedWrites: number;
    lastCleanupAt: string | null;
  };
  storageEncryption: {
    algorithm: "aes-256-gcm";
    keyAvailable: boolean;
    legacyPlaintextRecords: number;
  };
  updatedAt: string | null;
  supported: {
    operations: readonly string[];
    recordStates: readonly string[];
    outcomes: readonly string[];
    observationPoints: readonly string[];
    transports: readonly string[];
    requestBodyStatuses: readonly string[];
    requestBodyReasons: readonly string[];
    requestBodyEncodings: readonly string[];
    requestBodyCaptures: readonly string[];
  };
};

export type AntigravityHttpDiagnosticsConfigPatch = {
  enabled?: boolean;
  durationMinutes?: number;
  connectionIds?: string[] | null;
  maxRecordBytes?: number;
  maxTotalBytes?: number;
  maxRecords?: number;
  retentionMs?: number;
  maxStreamFragments?: number;
};

export type AntigravityHttpAttemptInput = {
  id: string;
  attemptId: string;
  logicalId: string;
  attemptNumber: number;
  operation: string;
  provider: string;
  connectionId: string | null;
  model: string | null;
  background: boolean;
  retryReason: string | null;
  startedAt: number;
  method: string;
  url: string | null;
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  requestBytes: number | null;
  requestTruncated: boolean;
  requestBodyStatus?: AntigravityHttpRequestBodyStatus;
  requestBodyReason?: AntigravityHttpRequestBodyReason | null;
  requestBodyEncoding?: AntigravityHttpRequestBodyEncoding | null;
  requestBodyCapture?: AntigravityHttpRequestBodyCapture | null;
  observationPoint: string;
  transport: string;
  noLog: boolean;
  state: AntigravityHttpRecordState;
  outcome: AntigravityHttpOutcome;
  streaming?: boolean;
};

export type AntigravityHttpAttemptResponsePatch = {
  status?: number | null;
  responseHeaders?: Record<string, string> | null;
  responseBody?: string | null;
  responseFragments?: AntigravityHttpDiagnosticFragment[] | null;
  responseBytes?: number | null;
  responseTruncated?: boolean;
  streaming?: boolean;
  endedAt?: number | null;
  durationMs?: number | null;
  error?: AntigravityHttpDiagnosticError | null;
  state?: AntigravityHttpRecordState;
  outcome?: AntigravityHttpOutcome;
  requestTruncated?: boolean;
  requestBody?: string | null;
  requestBytes?: number | null;
  requestBodyStatus?: AntigravityHttpRequestBodyStatus;
  requestBodyReason?: AntigravityHttpRequestBodyReason | null;
  requestBodyEncoding?: AntigravityHttpRequestBodyEncoding | null;
  requestBodyCapture?: AntigravityHttpRequestBodyCapture | null;
};

export type AntigravityHttpAttemptSummary = {
  id: string;
  attemptId: string;
  logicalId: string;
  attemptNumber: number;
  operation: string;
  provider: string;
  connectionId: string | null;
  model: string | null;
  background: boolean;
  retryReason: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  method: string | null;
  url: string | null;
  status: number | null;
  outcome: string;
  state: string;
  streaming: boolean;
  observationPoint: string;
  transport: string;
  noLog: boolean;
  requestBytes: number | null;
  responseBytes: number | null;
  requestTruncated: boolean;
  requestBodyStatus: AntigravityHttpRequestBodyStatus;
  requestBodyReason: AntigravityHttpRequestBodyReason | null;
  requestBodyEncoding: AntigravityHttpRequestBodyEncoding | null;
  requestBodyCapture: AntigravityHttpRequestBodyCapture | null;
  responseTruncated: boolean;
  hasRequestHeaders: boolean;
  hasRequestBody: boolean;
  hasResponseHeaders: boolean;
  hasResponseBody: boolean;
  hasResponseFragments: boolean;
  responseFragmentCount: number;
  error: AntigravityHttpDiagnosticError | null;
};

export type AntigravityHttpAttemptDetail = AntigravityHttpAttemptSummary & {
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  responseFragments: AntigravityHttpDiagnosticFragment[] | null;
  createdAt: string;
  updatedAt: string;
};

export type AntigravityHttpAttemptFilters = {
  operations?: string[];
  connectionIds?: string[];
  statuses?: number[];
  outcomes?: string[];
  states?: string[];
  logicalId?: string;
  attemptId?: string;
  model?: string;
  background?: boolean;
  noLog?: boolean;
  from?: number;
  to?: number;
  order?: "asc" | "desc";
};

type BoundedRecord = {
  id: string;
  attemptId: string;
  logicalId: string;
  attemptNumber: number;
  operation: string;
  provider: string;
  connectionId: string | null;
  model: string | null;
  background: boolean;
  retryReason: string | null;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  method: string;
  url: string | null;
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  requestBytes: number | null;
  requestTruncated: boolean;
  requestBodyStatus: AntigravityHttpRequestBodyStatus;
  requestBodyReason: AntigravityHttpRequestBodyReason | null;
  requestBodyEncoding: AntigravityHttpRequestBodyEncoding | null;
  requestBodyCapture: AntigravityHttpRequestBodyCapture | null;
  status: number | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  responseFragments: AntigravityHttpDiagnosticFragment[] | null;
  responseBytes: number | null;
  responseTruncated: boolean;
  streaming: boolean;
  error: AntigravityHttpDiagnosticError | null;
  state: AntigravityHttpRecordState;
  outcome: AntigravityHttpOutcome;
  observationPoint: string;
  transport: string;
  noLog: boolean;
};

/** Dedicated diagnostics SQLite file; never the main storage.sqlite. */
function getDb(): SqliteAdapter {
  return getAntigravityHttpDiagnosticsStorage();
}

function getExistingDb(): SqliteAdapter | null {
  return getExistingAntigravityHttpDiagnosticsStorage();
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (byteLength(value) <= maxBytes) return value;
  let out = Buffer.from(value, "utf8").subarray(0, maxBytes).toString("utf8");
  out = out.replace(/\uFFFD+$/g, "");
  return out;
}

function normalizeRequestBodyStatus(
  value: unknown,
  fallback: AntigravityHttpRequestBodyStatus
): AntigravityHttpRequestBodyStatus {
  return typeof value === "string" &&
    (ANTIGRAVITY_HTTP_REQUEST_BODY_STATUSES as readonly string[]).includes(value)
    ? (value as AntigravityHttpRequestBodyStatus)
    : fallback;
}

function normalizeRequestBodyReason(
  value: unknown,
  fallback: AntigravityHttpRequestBodyReason | null
): AntigravityHttpRequestBodyReason | null {
  if (value === null || value === undefined) return fallback;
  return typeof value === "string" &&
    (ANTIGRAVITY_HTTP_REQUEST_BODY_REASONS as readonly string[]).includes(value)
    ? (value as AntigravityHttpRequestBodyReason)
    : fallback;
}

function normalizeRequestBodyEncoding(
  value: unknown,
  fallback: AntigravityHttpRequestBodyEncoding | null
): AntigravityHttpRequestBodyEncoding | null {
  if (value === null || value === undefined) return fallback;
  return typeof value === "string" &&
    (ANTIGRAVITY_HTTP_REQUEST_BODY_ENCODINGS as readonly string[]).includes(value)
    ? (value as AntigravityHttpRequestBodyEncoding)
    : fallback;
}

function normalizeRequestBodyCapture(
  value: unknown,
  fallback: AntigravityHttpRequestBodyCapture | null
): AntigravityHttpRequestBodyCapture | null {
  if (value === null || value === undefined) return fallback;
  return typeof value === "string" &&
    (ANTIGRAVITY_HTTP_REQUEST_BODY_CAPTURES as readonly string[]).includes(value)
    ? (value as AntigravityHttpRequestBodyCapture)
    : fallback;
}

function bodyEncodingForBody(
  body: string | null,
  encoding: unknown,
  fallback: AntigravityHttpRequestBodyEncoding = "utf8"
): AntigravityHttpRequestBodyEncoding | null {
  if (body === null) return null;
  return normalizeRequestBodyEncoding(encoding, fallback);
}

function bodyCaptureForBody(
  body: string | null,
  capture: unknown,
  fallback: AntigravityHttpRequestBodyCapture | null = "exact"
): AntigravityHttpRequestBodyCapture | null {
  if (body === null) return null;
  return normalizeRequestBodyCapture(capture, fallback);
}

function defaultRequestBodyStatus(params: {
  requestBody: string | null;
  requestTruncated: boolean;
  method: string | null | undefined;
  noLog: boolean;
}): AntigravityHttpRequestBodyStatus {
  if (params.noLog) return "skipped";
  if (params.requestBody !== null) return params.requestTruncated ? "truncated" : "captured";
  const method = (params.method ?? "GET").toUpperCase();
  return method === "GET" || method === "HEAD" ? "not_present" : "unavailable";
}

function defaultRequestBodyReason(
  status: AntigravityHttpRequestBodyStatus
): AntigravityHttpRequestBodyReason | null {
  switch (status) {
    case "truncated":
      return "max_record_bytes";
    case "unavailable":
      return "legacy_not_recorded";
    case "skipped":
      return "no_log";
    case "incomplete":
      return "stream_not_consumed";
    default:
      return null;
  }
}

function parseJsonOrNull<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function parseConnectionFilter(value: string | null): string[] | null {
  if (!value) return null;
  const parsed = parseJsonOrNull<unknown>(value);
  if (!Array.isArray(parsed)) return null;
  const ids = parsed.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0
  );
  return ids.length > 0 ? ids : null;
}

function normalizeConnectionIds(value: string[] | null | undefined): string[] | null {
  if (value == null) return null;
  const ids = [...new Set(value.map((id) => id.trim()).filter(Boolean))];
  return ids.length > 0 ? ids : null;
}

function toIso(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return new Date(value).toISOString();
}

function cleanHeaders(
  headers: Record<string, string> | null | undefined
): Record<string, string> | null {
  if (!headers || typeof headers !== "object") return null;
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof key === "string" && typeof value === "string") result[key] = value;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function cleanFragments(
  fragments: AntigravityHttpDiagnosticFragment[] | null | undefined
): AntigravityHttpDiagnosticFragment[] | null {
  if (!Array.isArray(fragments)) return null;
  const result: AntigravityHttpDiagnosticFragment[] = [];
  for (const fragment of fragments) {
    if (!fragment || typeof fragment.data !== "string") continue;
    result.push({
      seq: Number.isFinite(fragment.seq) ? fragment.seq : result.length + 1,
      atMs: Number.isFinite(fragment.atMs) ? Math.max(0, Math.floor(fragment.atMs)) : 0,
      bytes: Number.isFinite(fragment.bytes) ? Math.max(0, Math.floor(fragment.bytes)) : 0,
      data: fragment.data,
    });
  }
  return result;
}

function cleanError(
  error: AntigravityHttpDiagnosticError | null | undefined
): AntigravityHttpDiagnosticError | null {
  if (!error || typeof error !== "object") return null;
  const kind = typeof error.kind === "string" && error.kind ? error.kind : "transport_error";
  const message = typeof error.message === "string" ? error.message : null;
  return {
    kind,
    name: typeof error.name === "string" ? error.name : null,
    message: message !== null ? truncateUtf8(message, MAX_ERROR_MESSAGE_BYTES) : null,
    code: typeof error.code === "string" ? error.code : null,
  };
}

function ensureConfigRow(db: SqliteAdapter): ConfigRow {
  db.prepare(
    `INSERT OR IGNORE INTO antigravity_http_diagnostics_config (
       id, enabled, max_record_bytes, max_total_bytes, max_records, retention_ms,
       max_stream_fragments, updated_at
     ) VALUES (1, 0, ?, ?, ?, ?, ?, 0)`
  ).run(
    DEFAULT_ANTIGRAVITY_HTTP_LIMITS.maxRecordBytes,
    DEFAULT_ANTIGRAVITY_HTTP_LIMITS.maxTotalBytes,
    DEFAULT_ANTIGRAVITY_HTTP_LIMITS.maxRecords,
    DEFAULT_ANTIGRAVITY_HTTP_LIMITS.retentionMs,
    DEFAULT_ANTIGRAVITY_HTTP_LIMITS.maxStreamFragments
  );
  return db
    .prepare("SELECT * FROM antigravity_http_diagnostics_config WHERE id = 1")
    .get() as ConfigRow;
}

function readConfigRow(db: SqliteAdapter): ConfigRow {
  const row = db.prepare("SELECT * FROM antigravity_http_diagnostics_config WHERE id = 1").get() as
    ConfigRow | undefined;
  return row ?? ensureConfigRow(db);
}

function isExpired(row: ConfigRow, now: number): boolean {
  return row.enabled === 1 && row.expires_at !== null && row.expires_at <= now;
}

function limitsFromRow(row: ConfigRow): AntigravityHttpDiagnosticsLimits {
  return {
    maxRecordBytes: row.max_record_bytes,
    maxTotalBytes: row.max_total_bytes,
    maxRecords: row.max_records,
    retentionMs: row.retention_ms,
    maxStreamFragments: row.max_stream_fragments,
  };
}

/**
 * Size budget of one record. Column names are not stored per row (they are
 * schema, not payload), so only the values count: counting the JSON key names
 * as well made the fixed row overhead alone exceed the minimum allowed
 * `maxRecordBytes` (1024) and silently dropped every request/response body.
 */
function recordSize(record: BoundedRecord): number {
  return byteLength(
    JSON.stringify(
      Object.values({
        id: record.id,
        attemptId: record.attemptId,
        logicalId: record.logicalId,
        attemptNumber: record.attemptNumber,
        operation: record.operation,
        provider: record.provider,
        connectionId: record.connectionId,
        model: record.model,
        background: record.background,
        retryReason: record.retryReason,
        startedAt: record.startedAt,
        endedAt: record.endedAt,
        durationMs: record.durationMs,
        method: record.method,
        url: record.url,
        requestHeaders: record.requestHeaders,
        requestBody: record.requestBody,
        requestBytes: record.requestBytes,
        requestTruncated: record.requestTruncated,
        requestBodyStatus: record.requestBodyStatus,
        requestBodyReason: record.requestBodyReason,
        requestBodyEncoding: record.requestBodyEncoding,
        requestBodyCapture: record.requestBodyCapture,
        status: record.status,
        responseHeaders: record.responseHeaders,
        responseBody: record.responseBody,
        responseFragments: record.responseFragments,
        responseBytes: record.responseBytes,
        responseTruncated: record.responseTruncated,
        streaming: record.streaming,
        error: record.error,
        state: record.state,
        outcome: record.outcome,
        observationPoint: record.observationPoint,
        transport: record.transport,
        noLog: record.noLog,
      })
    )
  );
}

function dropLastHeader(headers: Record<string, string>): Record<string, string> | null {
  const keys = Object.keys(headers);
  if (keys.length === 0) return null;
  delete headers[keys[keys.length - 1]];
  return Object.keys(headers).length > 0 ? headers : null;
}

function markRequestBodyTruncated(record: BoundedRecord): void {
  record.requestTruncated = true;
  record.requestBodyStatus = "truncated";
  record.requestBodyReason = "max_record_bytes";
}

function boundToBudget(record: BoundedRecord, maxBytes: number): BoundedRecord {
  if (record.noLog || record.state === "skipped") return record;
  if (recordSize(record) <= maxBytes) {
    if (record.state === "complete" && (record.requestTruncated || record.responseTruncated)) {
      record.state = "truncated";
    }
    return record;
  }

  let truncated = false;
  let guard = 0;
  while (recordSize(record) > maxBytes && guard < 20_000) {
    guard++;
    const excess = recordSize(record) - maxBytes;
    if (record.responseFragments && record.responseFragments.length > 0) {
      record.responseFragments = record.responseFragments.slice(0, -1);
      if (record.responseFragments.length === 0) record.responseFragments = null;
      record.responseTruncated = true;
      truncated = true;
      continue;
    }
    if (record.responseBody) {
      const nextLength = Math.max(0, byteLength(record.responseBody) - excess - 32);
      record.responseBody = truncateUtf8(record.responseBody, nextLength);
      if (!record.responseBody) record.responseBody = null;
      record.responseTruncated = true;
      truncated = true;
      continue;
    }
    if (record.requestBody) {
      const nextLength = Math.max(0, byteLength(record.requestBody) - excess - 32);
      if (record.requestBodyEncoding === "base64") {
        // Never slice a base64 string: decode to the exact byte prefix that
        // still fits the record budget and re-encode it.
        const raw = Buffer.from(record.requestBody, "base64");
        const maxRawBytes = Math.max(0, Math.floor(nextLength / 4) * 3);
        const prefix = raw.subarray(0, Math.min(raw.byteLength, maxRawBytes));
        record.requestBody = prefix.byteLength > 0 ? prefix.toString("base64") : null;
      } else {
        record.requestBody = truncateUtf8(record.requestBody, nextLength);
        if (!record.requestBody) record.requestBody = null;
      }
      if (record.requestBody === null) {
        record.requestBodyEncoding = null;
        record.requestBodyCapture = null;
      }
      markRequestBodyTruncated(record);
      truncated = true;
      continue;
    }
    if (record.responseHeaders) {
      record.responseHeaders = dropLastHeader(record.responseHeaders);
      record.responseTruncated = true;
      truncated = true;
      continue;
    }
    if (record.requestHeaders) {
      record.requestHeaders = dropLastHeader(record.requestHeaders);
      record.requestTruncated = true;
      truncated = true;
      continue;
    }
    if (record.error?.message) {
      record.error = { ...record.error, message: null };
      truncated = true;
      continue;
    }
    if (record.url) {
      const nextLength = Math.max(0, byteLength(record.url) - excess - 16);
      record.url = truncateUtf8(record.url, nextLength) || null;
      truncated = true;
      continue;
    }
    break;
  }

  if (truncated) {
    if (record.state === "complete") record.state = "truncated";
    else if (record.state === "in_progress") {
      record.requestTruncated = true;
    }
  }
  return record;
}

function nullSensitiveContent(record: BoundedRecord): BoundedRecord {
  record.noLog = true;
  record.state = "skipped";
  record.url = null;
  record.requestHeaders = null;
  record.requestBody = null;
  record.requestBytes = null;
  record.requestTruncated = false;
  record.requestBodyStatus = "skipped";
  record.requestBodyReason = "no_log";
  record.requestBodyEncoding = null;
  record.requestBodyCapture = null;
  record.responseHeaders = null;
  record.responseBody = null;
  record.responseFragments = null;
  record.responseBytes = null;
  record.responseTruncated = false;
  record.streaming = false;
  record.error = null;
  return record;
}

function fromRow(row: RecordRow): AntigravityHttpAttemptDetail {
  const content = decryptDiagnosticContentRow(row);
  const requestHeaders = parseJsonOrNull<Record<string, string>>(content.request_headers_json);
  const responseHeaders = parseJsonOrNull<Record<string, string>>(content.response_headers_json);
  const responseFragments = parseJsonOrNull<AntigravityHttpDiagnosticFragment[]>(
    content.response_fragments_json
  );
  const requestBodyStatus = normalizeRequestBodyStatus(
    row.request_body_status,
    defaultRequestBodyStatus({
      requestBody: content.request_body,
      requestTruncated: row.request_truncated === 1,
      method: row.method,
      noLog: row.no_log === 1,
    })
  );
  const requestBodyReason =
    requestBodyStatus === "captured" || requestBodyStatus === "not_present"
      ? null
      : normalizeRequestBodyReason(
          row.request_body_reason,
          defaultRequestBodyReason(requestBodyStatus)
        );
  // Rows written before byte-exact capture only ever stored text obtained by
  // decoding bytes as UTF-8; expose them as utf8 with an explicit `legacy`
  // fidelity marker instead of pretending the bytes are recoverable.
  const hasRequestBody = content.request_body !== null;
  const requestBodyEncoding = hasRequestBody
    ? normalizeRequestBodyEncoding(row.request_body_encoding, "utf8")
    : null;
  const requestBodyCapture = hasRequestBody
    ? normalizeRequestBodyCapture(row.request_body_capture, "legacy")
    : null;
  return {
    id: row.id,
    attemptId: row.attempt_id,
    logicalId: row.logical_id,
    attemptNumber: row.attempt_number,
    operation: row.operation,
    provider: row.provider,
    connectionId: row.connection_id,
    model: row.model,
    background: row.background === 1,
    retryReason: row.retry_reason,
    startedAt: toIso(row.started_at) ?? new Date(row.started_at).toISOString(),
    endedAt: toIso(row.ended_at),
    durationMs: row.duration_ms,
    method: row.method,
    url: content.url,
    status: row.status,
    outcome: row.outcome,
    state: row.state,
    streaming: row.streaming === 1,
    observationPoint: row.observation_point,
    transport: row.transport,
    noLog: row.no_log === 1,
    requestBytes: row.request_bytes,
    responseBytes: row.response_bytes,
    requestTruncated: row.request_truncated === 1,
    requestBodyStatus,
    requestBodyReason,
    requestBodyEncoding,
    requestBodyCapture,
    responseTruncated: row.response_truncated === 1,
    hasRequestHeaders: Boolean(requestHeaders && Object.keys(requestHeaders).length > 0),
    hasRequestBody,
    hasResponseHeaders: Boolean(responseHeaders && Object.keys(responseHeaders).length > 0),
    hasResponseBody: content.response_body !== null,
    hasResponseFragments: Boolean(responseFragments && responseFragments.length > 0),
    responseFragmentCount: responseFragments?.length ?? 0,
    error: parseJsonOrNull<AntigravityHttpDiagnosticError>(content.error_json),
    requestHeaders,
    requestBody: content.request_body,
    responseHeaders,
    responseBody: content.response_body,
    responseFragments,
    createdAt: toIso(row.created_at) ?? new Date(row.created_at).toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date(row.updated_at).toISOString(),
  };
}

function toSummary(record: AntigravityHttpAttemptDetail): AntigravityHttpAttemptSummary {
  const {
    requestHeaders,
    requestBody,
    responseHeaders,
    responseBody,
    responseFragments,
    createdAt,
    updatedAt,
    ...summary
  } = record;
  void requestHeaders;
  void requestBody;
  void responseHeaders;
  void responseBody;
  void responseFragments;
  void createdAt;
  void updatedAt;
  return summary;
}

function rowToDetail(row: RecordRow): AntigravityHttpAttemptDetail {
  return fromRow(row);
}

function legacyPlaintextWhereSql(): string {
  return SENSITIVE_CONTENT_COLUMNS.map(
    (column) => `(${column} IS NOT NULL AND ${column} NOT LIKE 'enc:v1:%')`
  ).join(" OR ");
}

function countLegacyPlaintextRecords(db: SqliteAdapter): number {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM antigravity_http_diagnostics_records
          WHERE ${legacyPlaintextWhereSql()}`
      )
      .get() as { count?: number } | undefined;
    return Math.max(0, Number(row?.count ?? 0));
  } catch {
    return 0;
  }
}

/**
 * One-time in-place upgrade for rows written before at-rest encryption existed.
 * New writes never take this path. When a key is configured, legacy plaintext
 * content is encrypted with the same field cipher and the WAL is truncated so
 * old frames do not remain on disk. Pre-existing backups are not rewritten and
 * must be removed by the operator if they may contain legacy plaintext.
 */
function migrateLegacyPlaintextRecords(db: SqliteAdapter): number {
  if (!diagnosticsEncryptionAvailable()) return 0;
  let rows: Array<ContentColumnRow & { id: string }>;
  try {
    rows = db
      .prepare(
        `SELECT id, ${SENSITIVE_CONTENT_COLUMNS.join(", ")}
           FROM antigravity_http_diagnostics_records
          WHERE ${legacyPlaintextWhereSql()}
          ORDER BY created_at ASC
          LIMIT ${MAX_EXPORT_RECORDS}`
      )
      .all() as Array<ContentColumnRow & { id: string }>;
  } catch {
    return 0;
  }
  if (rows.length === 0) return 0;

  let toggledSecureDelete = false;
  let migrated = 0;
  try {
    try {
      const previous = db.pragma("secure_delete", { simple: true });
      if (previous === 0 || previous === "0") {
        db.pragma("secure_delete = ON");
        toggledSecureDelete = true;
      }
    } catch {
      // secure_delete is a best-effort scrub of old pages; encryption is still applied.
    }
    const update = db.prepare(
      `UPDATE antigravity_http_diagnostics_records
          SET ${SENSITIVE_CONTENT_COLUMNS.map((column) => `${column} = ?`).join(", ")}
        WHERE id = ?`
    );
    db.transaction(() => {
      for (const row of rows) {
        let changed = false;
        const values: Array<string | null> = [];
        for (const column of SENSITIVE_CONTENT_COLUMNS) {
          const value = row[column];
          if (value === null || value === undefined) {
            values.push(null);
          } else if (looksEncrypted(value)) {
            values.push(value);
          } else {
            values.push(encryptDiagnosticContent(value));
            changed = true;
          }
        }
        if (!changed) continue;
        update.run(...values, row.id);
        migrated++;
      }
    })();
    if (migrated > 0) {
      try {
        db.checkpoint("TRUNCATE");
      } catch {
        // Encryption is already in place; a busy reader can keep the old WAL until the next checkpoint.
      }
    }
  } catch {
    return 0;
  } finally {
    if (toggledSecureDelete) {
      try {
        db.pragma("secure_delete = OFF");
      } catch {
        // Connection-local pragma; adapters recreate it on reopen.
      }
    }
  }
  return migrated;
}

function usageStats(db: SqliteAdapter): AntigravityHttpDiagnosticsStatus["usage"] {
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS record_count,
              COALESCE(SUM(record_bytes), 0) AS total_bytes,
              COALESCE(SUM(CASE WHEN state = 'in_progress' THEN 1 ELSE 0 END), 0) AS in_progress,
              MIN(started_at) AS oldest,
              MAX(started_at) AS newest
         FROM antigravity_http_diagnostics_records`
    )
    .get() as
    | {
        record_count: number;
        total_bytes: number;
        in_progress: number;
        oldest: number | null;
        newest: number | null;
      }
    | undefined;
  const byState: Record<string, number> = {};
  for (const row of db
    .prepare(
      "SELECT state, COUNT(*) AS count FROM antigravity_http_diagnostics_records GROUP BY state"
    )
    .all() as Array<{ state: string; count: number }>) {
    byState[row.state] = row.count;
  }
  const byOperation: Record<string, number> = {};
  for (const row of db
    .prepare(
      "SELECT operation, COUNT(*) AS count FROM antigravity_http_diagnostics_records GROUP BY operation"
    )
    .all() as Array<{ operation: string; count: number }>) {
    byOperation[row.operation] = row.count;
  }
  return {
    recordCount: aggregate?.record_count ?? 0,
    totalBytes: aggregate?.total_bytes ?? 0,
    inProgressCount: aggregate?.in_progress ?? 0,
    oldestStartedAt: toIso(aggregate?.oldest ?? null),
    newestStartedAt: toIso(aggregate?.newest ?? null),
    byState,
    byOperation,
  };
}

function buildStatus(db: SqliteAdapter, now: number): AntigravityHttpDiagnosticsStatus {
  let row = readConfigRow(db);
  if (isExpired(row, now)) {
    db.prepare(
      "UPDATE antigravity_http_diagnostics_config SET enabled = 0, disabled_at = ?, expires_at = NULL, updated_at = ? WHERE id = 1"
    ).run(now, now);
    row = readConfigRow(db);
  }
  const active = row.enabled === 1 && (row.expires_at === null || row.expires_at > now);
  return {
    version: ANTIGRAVITY_HTTP_DIAGNOSTICS_FORMAT_VERSION,
    enabled: row.enabled === 1,
    active,
    enabledAt: toIso(row.enabled_at),
    expiresAt: toIso(row.expires_at),
    connectionIds: parseConnectionFilter(row.connection_filter_json),
    limits: limitsFromRow(row),
    usage: usageStats(db),
    counters: {
      evictedRecords: row.evicted_count,
      droppedWrites: row.dropped_write_count,
      lastCleanupAt: toIso(row.last_cleanup_at),
    },
    storageEncryption: {
      algorithm: "aes-256-gcm",
      keyAvailable: diagnosticsEncryptionAvailable(),
      legacyPlaintextRecords: countLegacyPlaintextRecords(db),
    },
    updatedAt: toIso(row.updated_at),
    supported: {
      operations: ANTIGRAVITY_HTTP_OPERATIONS,
      recordStates: ANTIGRAVITY_HTTP_RECORD_STATES,
      outcomes: ANTIGRAVITY_HTTP_OUTCOMES,
      observationPoints: ANTIGRAVITY_HTTP_OBSERVATION_POINTS,
      transports: ANTIGRAVITY_HTTP_TRANSPORTS,
      requestBodyStatuses: ANTIGRAVITY_HTTP_REQUEST_BODY_STATUSES,
      requestBodyReasons: ANTIGRAVITY_HTTP_REQUEST_BODY_REASONS,
      requestBodyEncodings: ANTIGRAVITY_HTTP_REQUEST_BODY_ENCODINGS,
      requestBodyCaptures: ANTIGRAVITY_HTTP_REQUEST_BODY_CAPTURES,
    },
  };
}

function updateCleanupStamp(db: SqliteAdapter, now: number, _result: CleanupResult): void {
  db.prepare("UPDATE antigravity_http_diagnostics_config SET last_cleanup_at = ? WHERE id = 1").run(
    now
  );
}

type CleanupResult = {
  deleted: number;
  markedIncomplete: number;
  disabledExpired: boolean;
  errors: number;
};

function runCleanup(db: SqliteAdapter, now: number): CleanupResult {
  const result: CleanupResult = {
    deleted: 0,
    markedIncomplete: 0,
    disabledExpired: false,
    errors: 0,
  };
  try {
    const row = readConfigRow(db);
    if (isExpired(row, now)) {
      const disabled = db
        .prepare(
          "UPDATE antigravity_http_diagnostics_config SET enabled = 0, disabled_at = ?, expires_at = NULL, updated_at = ? WHERE id = 1 AND enabled = 1"
        )
        .run(now, now);
      result.disabledExpired = disabled.changes > 0;
    }
    const staleBefore = now - STALE_IN_PROGRESS_MS;
    const stale = db
      .prepare(
        `UPDATE antigravity_http_diagnostics_records
            SET state = 'incomplete',
                outcome = 'incomplete',
                ended_at = COALESCE(ended_at, updated_at),
                duration_ms = COALESCE(duration_ms, MAX(0, updated_at - started_at)),
                request_body_status = CASE
                  WHEN request_body_status = 'pending' THEN 'incomplete'
                  ELSE request_body_status
                END,
                request_body_reason = CASE
                  WHEN request_body_status = 'pending' THEN 'stream_not_consumed'
                  ELSE request_body_reason
                END,
                updated_at = ?
          WHERE state = 'in_progress' AND updated_at < ?`
      )
      .run(now, staleBefore);
    result.markedIncomplete = stale.changes;

    const retentionMs = row.retention_ms;
    const cutoff = now - retentionMs;
    const deleted = db
      .prepare("DELETE FROM antigravity_http_diagnostics_records WHERE started_at < ?")
      .run(cutoff);
    result.deleted = deleted.changes;
  } catch {
    result.errors++;
  }
  try {
    updateCleanupStamp(db, now, result);
  } catch {
    result.errors++;
  }
  // Truncate the WAL so expired ciphertext frames do not outlive the row.
  checkpointAntigravityHttpDiagnosticsStorage(db);
  return result;
}

function maybeCleanup(db: SqliteAdapter, now: number): void {
  try {
    const row = readConfigRow(db);
    if (row.last_cleanup_at !== null && now - row.last_cleanup_at < CLEANUP_THROTTLE_MS) return;
    runCleanup(db, now);
  } catch {
    /* cleanup is best effort and must not break diagnostics */
  }
}

export function cleanupAntigravityHttpDiagnostics(): CleanupResult {
  try {
    // Never create the diagnostics file just because the periodic cleanup ran.
    const db = getExistingDb();
    if (!db) return { deleted: 0, markedIncomplete: 0, disabledExpired: false, errors: 0 };
    const now = Date.now();
    return runCleanup(db, now);
  } catch {
    return { deleted: 0, markedIncomplete: 0, disabledExpired: false, errors: 1 };
  }
}

export function getAntigravityHttpDiagnosticsCaptureConfig(): AntigravityHttpDiagnosticsCaptureConfig | null {
  try {
    // Fail closed before touching storage: never capture payloads without the
    // at-rest encryption key, including when an old enabled config exists.
    if (!diagnosticsEncryptionAvailable()) return null;
    // Hot path: read only; never create the diagnostics file or migrate rows.
    const db = getExistingDb();
    if (!db) return null;
    const row = db
      .prepare("SELECT * FROM antigravity_http_diagnostics_config WHERE id = 1")
      .get() as ConfigRow | undefined;
    if (!row) return null;
    const now = Date.now();
    if (row.enabled !== 1) return null;
    if (row.expires_at !== null && row.expires_at <= now) return null;
    return {
      maxRecordBytes: row.max_record_bytes,
      maxTotalBytes: row.max_total_bytes,
      maxRecords: row.max_records,
      retentionMs: row.retention_ms,
      maxStreamFragments: row.max_stream_fragments,
      connectionIds: parseConnectionFilter(row.connection_filter_json),
    };
  } catch {
    return null;
  }
}

export function getAntigravityHttpDiagnosticsStatus(): AntigravityHttpDiagnosticsStatus {
  const db = getDb();
  const now = Date.now();
  migrateLegacyPlaintextRecords(db);
  maybeCleanup(db, now);
  return buildStatus(db, now);
}

function validateLimit(name: keyof typeof ANTIGRAVITY_HTTP_LIMIT_RANGES, value: number): number {
  const range = ANTIGRAVITY_HTTP_LIMIT_RANGES[name];
  if (!Number.isSafeInteger(value) || value < range.min || value > range.max) {
    throw new TypeError(`${name} must be an integer between ${range.min} and ${range.max}`);
  }
  return value;
}

export function updateAntigravityHttpDiagnosticsConfig(
  patch: AntigravityHttpDiagnosticsConfigPatch
): AntigravityHttpDiagnosticsStatus {
  const db = getDb();
  const now = Date.now();
  migrateLegacyPlaintextRecords(db);
  const row = readConfigRow(db);
  if (patch.enabled === true) {
    // Never confirm capture as enabled without working at-rest encryption,
    // even when the stored config was already active before this update.
    assertDiagnosticsEncryptionAvailable();
  }
  const updates: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown) => {
    updates.push(`${column} = ?`);
    params.push(value);
  };

  if (patch.maxRecordBytes !== undefined)
    set("max_record_bytes", validateLimit("maxRecordBytes", patch.maxRecordBytes));
  if (patch.maxTotalBytes !== undefined)
    set("max_total_bytes", validateLimit("maxTotalBytes", patch.maxTotalBytes));
  if (patch.maxRecords !== undefined)
    set("max_records", validateLimit("maxRecords", patch.maxRecords));
  if (patch.retentionMs !== undefined)
    set("retention_ms", validateLimit("retentionMs", patch.retentionMs));
  if (patch.maxStreamFragments !== undefined)
    set("max_stream_fragments", validateLimit("maxStreamFragments", patch.maxStreamFragments));
  if (patch.connectionIds !== undefined) {
    set("connection_filter_json", JSON.stringify(normalizeConnectionIds(patch.connectionIds)));
    if (normalizeConnectionIds(patch.connectionIds) === null) {
      updates[updates.length - 1] = "connection_filter_json = ?";
      params[params.length - 1] = null;
    }
  }

  if (patch.durationMinutes !== undefined) {
    validateLimit("durationMinutes", patch.durationMinutes);
  }
  const wasActive = row.enabled === 1 && (row.expires_at === null || row.expires_at > now);
  if (patch.enabled === true) {
    if (!wasActive) {
      set("enabled", 1);
      set("enabled_at", now);
      set("disabled_at", null);
      set(
        "expires_at",
        now + (patch.durationMinutes ?? DEFAULT_ANTIGRAVITY_DIAGNOSTICS_DURATION_MINUTES) * 60_000
      );
    } else if (patch.durationMinutes !== undefined) {
      set("expires_at", now + patch.durationMinutes * 60_000);
    }
  } else if (patch.enabled === false) {
    set("enabled", 0);
    set("disabled_at", now);
    set("expires_at", null);
  } else if (patch.durationMinutes !== undefined && wasActive) {
    set("expires_at", now + patch.durationMinutes * 60_000);
  }

  set("updated_at", now);
  db.prepare(
    `UPDATE antigravity_http_diagnostics_config SET ${updates.join(", ")} WHERE id = 1`
  ).run(...params);
  return buildStatus(db, now);
}

function evictForLimits(
  db: SqliteAdapter,
  config: AntigravityHttpDiagnosticsCaptureConfig,
  extraBytes: number,
  excludeId?: string
): void {
  const aggregate = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(record_bytes), 0) AS total
         FROM antigravity_http_diagnostics_records`
    )
    .get() as { count: number; total: number } | undefined;
  const existing = excludeId
    ? (db
        .prepare("SELECT record_bytes FROM antigravity_http_diagnostics_records WHERE id = ?")
        .get(excludeId) as { record_bytes: number } | undefined)
    : undefined;
  let count = Math.max(0, (aggregate?.count ?? 0) - (existing ? 1 : 0));
  let total = Math.max(0, (aggregate?.total ?? 0) - (existing?.record_bytes ?? 0));
  let evicted = 0;
  while (count + 1 > config.maxRecords || total + extraBytes > config.maxTotalBytes) {
    const oldest = db
      .prepare(
        `SELECT id, record_bytes FROM antigravity_http_diagnostics_records
          WHERE (? IS NULL OR id <> ?)
          ORDER BY started_at ASC, created_at ASC
          LIMIT 1`
      )
      .get(excludeId ?? null, excludeId ?? null) as
      { id: string; record_bytes: number } | undefined;
    if (!oldest) break;
    db.prepare("DELETE FROM antigravity_http_diagnostics_records WHERE id = ?").run(oldest.id);
    count = Math.max(0, count - 1);
    total = Math.max(0, total - oldest.record_bytes);
    evicted++;
  }
  if (evicted > 0) {
    db.prepare(
      "UPDATE antigravity_http_diagnostics_config SET evicted_count = evicted_count + ? WHERE id = 1"
    ).run(evicted);
  }
}

function recordDroppedWrite(): void {
  try {
    const db = getDb();
    ensureConfigRow(db);
    db.prepare(
      "UPDATE antigravity_http_diagnostics_config SET dropped_write_count = dropped_write_count + 1 WHERE id = 1"
    ).run();
  } catch {
    /* nothing can be persisted if the database itself is unavailable */
  }
}

export function insertAntigravityHttpAttempt(input: AntigravityHttpAttemptInput): boolean {
  let db: SqliteAdapter | null = null;
  try {
    db = getDb();
    ensureConfigRow(db);
    const now = Date.now();
    const row = readConfigRow(db);
    const config: AntigravityHttpDiagnosticsCaptureConfig = {
      maxRecordBytes: row.max_record_bytes,
      maxTotalBytes: row.max_total_bytes,
      maxRecords: row.max_records,
      retentionMs: row.retention_ms,
      maxStreamFragments: row.max_stream_fragments,
      connectionIds: parseConnectionFilter(row.connection_filter_json),
    };
    if (
      config.connectionIds &&
      (!input.connectionId || !config.connectionIds.includes(input.connectionId))
    ) {
      return false;
    }

    const method = truncateUtf8(input.method || "GET", 16).toUpperCase();
    const requestTruncated = input.requestTruncated === true;
    const requestBodyValue = typeof input.requestBody === "string" ? input.requestBody : null;
    const requestBodyStatus = normalizeRequestBodyStatus(
      input.requestBodyStatus,
      defaultRequestBodyStatus({
        requestBody: requestBodyValue,
        requestTruncated,
        method,
        noLog: input.noLog === true,
      })
    );
    const requestBodyReason =
      requestBodyStatus === "captured" || requestBodyStatus === "not_present"
        ? null
        : normalizeRequestBodyReason(
            input.requestBodyReason,
            defaultRequestBodyReason(requestBodyStatus)
          );
    const requestBodyEncoding = bodyEncodingForBody(
      requestBodyValue,
      input.requestBodyEncoding,
      "utf8"
    );
    const requestBodyCapture = bodyCaptureForBody(
      requestBodyValue,
      input.requestBodyCapture,
      requestBodyEncoding ? "exact" : null
    );
    const record: BoundedRecord = {
      id: input.id,
      attemptId: input.attemptId,
      logicalId: truncateUtf8(input.logicalId, 200),
      attemptNumber: Math.max(1, Math.floor(input.attemptNumber)),
      operation: truncateUtf8(input.operation, 64) || "other",
      provider: truncateUtf8(input.provider, 64) || "antigravity",
      connectionId: input.connectionId ? truncateUtf8(input.connectionId, 200) : null,
      model: input.model ? truncateUtf8(input.model, 200) : null,
      background: input.background,
      retryReason: input.retryReason ? truncateUtf8(input.retryReason, 128) : null,
      startedAt: Number.isFinite(input.startedAt) ? Math.floor(input.startedAt) : now,
      endedAt: null,
      durationMs: null,
      method,
      url: input.url,
      requestHeaders: cleanHeaders(input.requestHeaders),
      requestBody: requestBodyValue,
      requestBytes:
        typeof input.requestBytes === "number" && Number.isFinite(input.requestBytes)
          ? Math.max(0, Math.floor(input.requestBytes))
          : null,
      requestTruncated,
      requestBodyStatus,
      requestBodyReason,
      requestBodyEncoding,
      requestBodyCapture,
      status: null,
      responseHeaders: null,
      responseBody: null,
      responseFragments: null,
      responseBytes: null,
      responseTruncated: false,
      streaming: input.streaming === true,
      error: null,
      state: input.state,
      outcome: input.outcome,
      observationPoint: truncateUtf8(input.observationPoint, 64) || "application_before_transport",
      transport: truncateUtf8(input.transport, 64) || "node_fetch",
      noLog: input.noLog === true,
    };
    if (record.noLog || record.state === "skipped") nullSensitiveContent(record);
    const budget = Math.max(1024, Math.min(config.maxRecordBytes, config.maxTotalBytes));
    const bounded = boundToBudget(record, budget);
    const size = recordSize(bounded);
    const encrypted = encryptBoundedRecordContent(bounded);

    db.transaction(() => {
      evictForLimits(db as SqliteAdapter, config, size);
      (db as SqliteAdapter)
        .prepare(
          `INSERT INTO antigravity_http_diagnostics_records (
             id, attempt_id, logical_id, attempt_number, operation, provider, connection_id, model,
             background, retry_reason, started_at, ended_at, duration_ms, method, url,
             request_headers_json, request_body, request_bytes, request_truncated,
             request_body_status, request_body_reason, request_body_encoding,
             request_body_capture, status,
             response_headers_json, response_body, response_fragments_json, response_bytes,
             response_truncated, streaming, error_json, state, outcome, observation_point,
             transport, no_log, record_bytes, created_at, updated_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             NULL, NULL, NULL, NULL, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?
           )`
        )
        .run(
          bounded.id,
          bounded.attemptId,
          bounded.logicalId,
          bounded.attemptNumber,
          bounded.operation,
          bounded.provider,
          bounded.connectionId,
          bounded.model,
          bounded.background ? 1 : 0,
          bounded.retryReason,
          bounded.startedAt,
          bounded.method,
          encrypted.url,
          encrypted.request_headers_json,
          encrypted.request_body,
          bounded.requestBytes,
          bounded.requestTruncated ? 1 : 0,
          bounded.requestBodyStatus,
          bounded.requestBodyReason,
          bounded.requestBodyEncoding,
          bounded.requestBodyCapture,
          bounded.responseTruncated ? 1 : 0,
          bounded.streaming ? 1 : 0,
          bounded.state,
          bounded.outcome,
          bounded.observationPoint,
          bounded.transport,
          bounded.noLog ? 1 : 0,
          size,
          now,
          now
        );
    })();
    maybeCleanup(db, now);
    return true;
  } catch {
    recordDroppedWrite();
    return false;
  }
}

export function updateAntigravityHttpAttempt(
  attemptId: string,
  patch: AntigravityHttpAttemptResponsePatch
): boolean {
  let db: SqliteAdapter | null = null;
  try {
    db = getDb();
    ensureConfigRow(db);
    const existing = db
      .prepare("SELECT * FROM antigravity_http_diagnostics_records WHERE attempt_id = ?")
      .get(attemptId) as RecordRow | undefined;
    if (!existing) return false;
    const now = Date.now();
    const rowConfig = readConfigRow(db);
    const config: AntigravityHttpDiagnosticsCaptureConfig = {
      maxRecordBytes: rowConfig.max_record_bytes,
      maxTotalBytes: rowConfig.max_total_bytes,
      maxRecords: rowConfig.max_records,
      retentionMs: rowConfig.retention_ms,
      maxStreamFragments: rowConfig.max_stream_fragments,
      connectionIds: parseConnectionFilter(rowConfig.connection_filter_json),
    };
    const existingContent = decryptDiagnosticContentRow(existing);
    const existingRequestBodyStatus = normalizeRequestBodyStatus(
      existing.request_body_status,
      defaultRequestBodyStatus({
        requestBody: existingContent.request_body,
        requestTruncated: existing.request_truncated === 1,
        method: existing.method,
        noLog: existing.no_log === 1,
      })
    );
    const existingRequestBodyReason =
      existingRequestBodyStatus === "captured" || existingRequestBodyStatus === "not_present"
        ? null
        : normalizeRequestBodyReason(
            existing.request_body_reason,
            defaultRequestBodyReason(existingRequestBodyStatus)
          );
    const mergedRequestBody: string | null =
      patch.requestBody !== undefined ? patch.requestBody : existingContent.request_body;
    const mergedRequestBytes =
      patch.requestBytes !== undefined ? patch.requestBytes : existing.request_bytes;
    const mergedRequestTruncated = patch.requestTruncated ?? existing.request_truncated === 1;
    const mergedRequestBodyStatus =
      patch.requestBodyStatus !== undefined
        ? normalizeRequestBodyStatus(patch.requestBodyStatus, existingRequestBodyStatus)
        : existingRequestBodyStatus;
    const clearedReasonStatus =
      mergedRequestBodyStatus === "captured" || mergedRequestBodyStatus === "not_present";
    let mergedRequestBodyReason: AntigravityHttpRequestBodyReason | null;
    if (patch.requestBodyReason !== undefined || patch.requestBodyStatus !== undefined) {
      mergedRequestBodyReason = clearedReasonStatus
        ? null
        : normalizeRequestBodyReason(
            patch.requestBodyReason ??
              (patch.requestBodyStatus !== undefined
                ? defaultRequestBodyReason(mergedRequestBodyStatus)
                : existingRequestBodyReason),
            defaultRequestBodyReason(mergedRequestBodyStatus)
          );
    } else {
      mergedRequestBodyReason = existingRequestBodyReason;
    }
    const mergedRequestBodyEncoding = bodyEncodingForBody(
      mergedRequestBody,
      patch.requestBodyEncoding !== undefined
        ? patch.requestBodyEncoding
        : existing.request_body_encoding,
      "utf8"
    );
    const mergedRequestBodyCapture = bodyCaptureForBody(
      mergedRequestBody,
      patch.requestBodyCapture !== undefined
        ? patch.requestBodyCapture
        : existing.request_body_capture,
      patch.requestBodyCapture !== undefined ? "exact" : "legacy"
    );
    const record: BoundedRecord = {
      id: existing.id,
      attemptId: existing.attempt_id,
      logicalId: existing.logical_id,
      attemptNumber: existing.attempt_number,
      operation: existing.operation,
      provider: existing.provider,
      connectionId: existing.connection_id,
      model: existing.model,
      background: existing.background === 1,
      retryReason: existing.retry_reason,
      startedAt: existing.started_at,
      endedAt: patch.endedAt !== undefined ? patch.endedAt : existing.ended_at,
      durationMs: patch.durationMs !== undefined ? patch.durationMs : existing.duration_ms,
      method: existing.method || "GET",
      url: existingContent.url,
      requestHeaders: parseJsonOrNull<Record<string, string>>(existingContent.request_headers_json),
      requestBody: mergedRequestBody,
      requestBytes: mergedRequestBytes,
      requestTruncated: mergedRequestTruncated,
      requestBodyStatus: mergedRequestBodyStatus,
      requestBodyReason: mergedRequestBodyReason,
      requestBodyEncoding: mergedRequestBodyEncoding,
      requestBodyCapture: mergedRequestBodyCapture,
      status: patch.status !== undefined ? patch.status : existing.status,
      responseHeaders:
        patch.responseHeaders !== undefined
          ? cleanHeaders(patch.responseHeaders)
          : parseJsonOrNull<Record<string, string>>(existingContent.response_headers_json),
      responseBody:
        patch.responseBody !== undefined ? patch.responseBody : existingContent.response_body,
      responseFragments:
        patch.responseFragments !== undefined
          ? cleanFragments(patch.responseFragments)
          : parseJsonOrNull<AntigravityHttpDiagnosticFragment[]>(
              existingContent.response_fragments_json
            ),
      responseBytes:
        patch.responseBytes !== undefined ? patch.responseBytes : existing.response_bytes,
      responseTruncated: patch.responseTruncated ?? existing.response_truncated === 1,
      streaming: patch.streaming ?? existing.streaming === 1,
      error:
        patch.error !== undefined
          ? cleanError(patch.error)
          : parseJsonOrNull<AntigravityHttpDiagnosticError>(existingContent.error_json),
      state: patch.state ?? (existing.state as AntigravityHttpRecordState),
      outcome: patch.outcome ?? (existing.outcome as AntigravityHttpOutcome),
      observationPoint: existing.observation_point,
      transport: existing.transport,
      noLog: existing.no_log === 1,
    };
    if (record.noLog || existing.state === "skipped") nullSensitiveContent(record);
    const budget = Math.max(1024, Math.min(config.maxRecordBytes, config.maxTotalBytes));
    const bounded = boundToBudget(record, budget);
    const size = recordSize(bounded);
    const encrypted = encryptBoundedRecordContent(bounded);
    db.transaction(() => {
      evictForLimits(db as SqliteAdapter, config, size, existing.id);
      (db as SqliteAdapter)
        .prepare(
          `UPDATE antigravity_http_diagnostics_records
              SET request_body = ?, request_bytes = ?, request_truncated = ?,
                  request_body_status = ?, request_body_reason = ?,
                  request_body_encoding = ?, request_body_capture = ?,
                  request_headers_json = ?, url = ?, status = ?, response_headers_json = ?,
                  response_body = ?, response_fragments_json = ?, response_bytes = ?,
                  response_truncated = ?, streaming = ?, error_json = ?, ended_at = ?,
                  duration_ms = ?, state = ?, outcome = ?, record_bytes = ?, updated_at = ?
            WHERE attempt_id = ?`
        )
        .run(
          encrypted.request_body,
          bounded.requestBytes,
          bounded.requestTruncated ? 1 : 0,
          bounded.requestBodyStatus,
          bounded.requestBodyReason,
          bounded.requestBodyEncoding,
          bounded.requestBodyCapture,
          encrypted.request_headers_json,
          encrypted.url,
          bounded.status,
          encrypted.response_headers_json,
          encrypted.response_body,
          encrypted.response_fragments_json,
          bounded.responseBytes,
          bounded.responseTruncated ? 1 : 0,
          bounded.streaming ? 1 : 0,
          encrypted.error_json,
          bounded.endedAt,
          bounded.durationMs,
          bounded.state,
          bounded.outcome,
          size,
          now,
          bounded.attemptId
        );
    })();
    return true;
  } catch {
    recordDroppedWrite();
    return false;
  }
}

function buildFilterSql(filters: AntigravityHttpAttemptFilters): {
  where: string;
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const addIn = (column: string, values: string[] | undefined) => {
    if (!values || values.length === 0) return;
    clauses.push(`${column} IN (${values.map(() => "?").join(", ")})`);
    params.push(...values);
  };
  addIn("operation", filters.operations);
  addIn("connection_id", filters.connectionIds);
  addIn("outcome", filters.outcomes);
  addIn("state", filters.states);
  if (filters.statuses && filters.statuses.length > 0) {
    clauses.push(`status IN (${filters.statuses.map(() => "?").join(", ")})`);
    params.push(...filters.statuses);
  }
  if (filters.logicalId) {
    clauses.push("logical_id = ?");
    params.push(filters.logicalId);
  }
  if (filters.attemptId) {
    clauses.push("attempt_id = ?");
    params.push(filters.attemptId);
  }
  if (filters.model) {
    clauses.push("model = ?");
    params.push(filters.model);
  }
  if (filters.background !== undefined) {
    clauses.push("background = ?");
    params.push(filters.background ? 1 : 0);
  }
  if (filters.noLog !== undefined) {
    clauses.push("no_log = ?");
    params.push(filters.noLog ? 1 : 0);
  }
  if (filters.from !== undefined) {
    clauses.push("started_at >= ?");
    params.push(filters.from);
  }
  if (filters.to !== undefined) {
    clauses.push("started_at <= ?");
    params.push(filters.to);
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

export function listAntigravityHttpAttempts(
  filters: AntigravityHttpAttemptFilters = {},
  paging: { limit?: number; offset?: number } = {}
): {
  data: AntigravityHttpAttemptSummary[];
  meta: { total: number; limit: number; offset: number; order: "asc" | "desc" };
} {
  const order = filters.order === "asc" ? "ASC" : "DESC";
  const limit = Math.min(
    MAX_LIST_LIMIT,
    Math.max(1, Number.isFinite(paging.limit) ? Math.floor(paging.limit as number) : 50)
  );
  const offset = Math.max(
    0,
    Number.isFinite(paging.offset) ? Math.floor(paging.offset as number) : 0
  );
  const db = getExistingDb();
  if (!db) {
    return {
      data: [],
      meta: { total: 0, limit, offset, order: order === "ASC" ? "asc" : "desc" },
    };
  }
  const now = Date.now();
  migrateLegacyPlaintextRecords(db);
  maybeCleanup(db, now);
  const { where, params } = buildFilterSql(filters);
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS count FROM antigravity_http_diagnostics_records ${where}`)
    .get(...params) as { count: number } | undefined;
  const rows = db
    .prepare(
      `SELECT * FROM antigravity_http_diagnostics_records ${where}
        ORDER BY started_at ${order}, attempt_number ${order}, id ${order}
        LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as RecordRow[];
  return {
    data: rows.map((row) => toSummary(rowToDetail(row))),
    meta: { total: totalRow?.count ?? 0, limit, offset, order: order === "ASC" ? "asc" : "desc" },
  };
}

export function getAntigravityHttpAttempt(
  idOrAttemptId: string
): AntigravityHttpAttemptDetail | null {
  const db = getExistingDb();
  if (!db) return null;
  migrateLegacyPlaintextRecords(db);
  const row = db
    .prepare(
      "SELECT * FROM antigravity_http_diagnostics_records WHERE id = ? OR attempt_id = ? LIMIT 1"
    )
    .get(idOrAttemptId, idOrAttemptId) as RecordRow | undefined;
  return row ? rowToDetail(row) : null;
}

export function listAntigravityHttpAttemptsForExport(
  filters: AntigravityHttpAttemptFilters = {},
  ids?: string[]
): AntigravityHttpAttemptDetail[] {
  const db = getExistingDb();
  if (!db) return [];
  const now = Date.now();
  migrateLegacyPlaintextRecords(db);
  maybeCleanup(db, now);
  if (ids && ids.length > 0) {
    const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(
      0,
      MAX_EXPORT_RECORDS
    );
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT * FROM antigravity_http_diagnostics_records
          WHERE id IN (${placeholders}) OR attempt_id IN (${placeholders})
          ORDER BY started_at DESC, attempt_number DESC`
      )
      .all(...unique, ...unique) as RecordRow[];
    return rows.map(rowToDetail);
  }
  const { where, params } = buildFilterSql(filters);
  const order = filters.order === "asc" ? "ASC" : "DESC";
  const rows = db
    .prepare(
      `SELECT * FROM antigravity_http_diagnostics_records ${where}
        ORDER BY started_at ${order}, attempt_number ${order}
        LIMIT ?`
    )
    .all(...params, MAX_EXPORT_RECORDS) as RecordRow[];
  return rows.map(rowToDetail);
}

export function clearAntigravityHttpDiagnosticsRecords(): number {
  const db = getExistingDb();
  if (!db) return 0;
  ensureConfigRow(db);
  const result = db.prepare("DELETE FROM antigravity_http_diagnostics_records").run();
  // Removed diagnostic content must not linger in the WAL sidecar.
  checkpointAntigravityHttpDiagnosticsStorage(db);
  return result.changes;
}
