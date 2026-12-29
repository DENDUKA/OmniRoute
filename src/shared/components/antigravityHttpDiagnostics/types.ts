/**
 * Client-side view types for the Antigravity HTTP diagnostics journal.
 *
 * Mirrors the management API contract documented in
 * `docs/architecture/ANTIGRAVITY_HTTP_DIAGNOSTICS.md`. These types are deliberately
 * local to the client bundle: the server storage module pulls native SQLite and
 * must never be imported by a client component.
 */

export const DEFAULT_OPERATIONS: readonly string[] = [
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
];

export const RECORD_STATES: readonly string[] = [
  "in_progress",
  "complete",
  "truncated",
  "skipped",
  "incomplete",
];

export const OUTCOMES: readonly string[] = [
  "in_progress",
  "success",
  "http_error",
  "transport_error",
  "timeout",
  "cancelled",
  "incomplete",
];

export const OBSERVATION_POINTS: readonly string[] = [
  "application_before_transport",
  "transport_bridge_request",
];

export const TRANSPORTS: readonly string[] = ["node_fetch", "antigravity_go_tls", "injected_fetch"];

export const REQUEST_BODY_STATUSES: readonly string[] = [
  "pending",
  "captured",
  "truncated",
  "not_present",
  "unavailable",
  "incomplete",
  "skipped",
];

export type RequestBodyStatus =
  "pending" | "captured" | "truncated" | "not_present" | "unavailable" | "incomplete" | "skipped";

export const REQUEST_BODY_REASONS: readonly string[] = [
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
];

export type RequestBodyReason =
  | "no_log"
  | "max_record_bytes"
  | "request_body_used"
  | "unsupported_body_type"
  | "body_read_failed"
  | "body_serialization_failed"
  | "legacy_not_recorded"
  | "stream_error"
  | "stream_cancelled"
  | "stream_not_consumed"
  | "transport_error";

/** How the stored request body string encodes the observed bytes. */
export const REQUEST_BODY_ENCODINGS: readonly string[] = ["utf8", "base64"];

export type RequestBodyEncoding = "utf8" | "base64";

/**
 * How faithfully the stored request body represents what the transport received:
 * `exact` — exact bytes (or its exact prefix), `reconstructed` — a fresh FormData
 * serialization whose multipart boundary/headers may differ, `legacy` — a row from
 * before byte-exact capture whose fidelity is unknown.
 */
export const REQUEST_BODY_CAPTURES: readonly string[] = ["exact", "reconstructed", "legacy"];

export type RequestBodyCapture = "exact" | "reconstructed" | "legacy";

export type DiagnosticsLimits = {
  maxRecordBytes: number;
  maxTotalBytes: number;
  maxRecords: number;
  retentionMs: number;
  maxStreamFragments: number;
};

export type DiagnosticsUsage = {
  recordCount: number;
  totalBytes: number;
  inProgressCount: number;
  oldestStartedAt: string | null;
  newestStartedAt: string | null;
  byState: Record<string, number>;
  byOperation: Record<string, number>;
};

export type DiagnosticsCounters = {
  evictedRecords: number;
  droppedWrites: number;
  lastCleanupAt: string | null;
};

export type DiagnosticsSupported = {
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

export type DiagnosticsStorageEncryption = {
  algorithm: string;
  keyAvailable: boolean;
  legacyPlaintextRecords: number;
};

export type DiagnosticsStatus = {
  version: number;
  enabled: boolean;
  active: boolean;
  enabledAt: string | null;
  expiresAt: string | null;
  connectionIds: string[] | null;
  limits: DiagnosticsLimits;
  usage: DiagnosticsUsage;
  counters: DiagnosticsCounters;
  storageEncryption: DiagnosticsStorageEncryption;
  updatedAt: string | null;
  supported: DiagnosticsSupported;
};

export type DiagnosticsErrorInfo = {
  kind: string;
  name: string | null;
  message: string | null;
  code: string | null;
};

export type DiagnosticsAttemptSummary = {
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
  requestBodyStatus: RequestBodyStatus;
  requestBodyReason: RequestBodyReason | null;
  requestBodyEncoding: RequestBodyEncoding | null;
  requestBodyCapture: RequestBodyCapture | null;
  responseTruncated: boolean;
  hasRequestHeaders: boolean;
  hasRequestBody: boolean;
  hasResponseHeaders: boolean;
  hasResponseBody: boolean;
  hasResponseFragments: boolean;
  responseFragmentCount: number;
  error: DiagnosticsErrorInfo | null;
};

export type DiagnosticsFragment = {
  seq: number;
  atMs: number;
  bytes: number;
  data: string;
};

export type DiagnosticsAttemptDetail = DiagnosticsAttemptSummary & {
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
  responseFragments: DiagnosticsFragment[] | null;
  createdAt: string;
  updatedAt: string;
};

export type DiagnosticsListMeta = {
  total: number;
  limit: number;
  offset: number;
  order: "asc" | "desc";
};

export type DiagnosticsConfigPatch = {
  durationMinutes?: number;
  connectionIds?: string[] | null;
  maxRecordBytes?: number;
  maxTotalBytes?: number;
  maxRecords?: number;
  retentionMs?: number;
  maxStreamFragments?: number;
};

export type DiagnosticsCleanupResult = {
  deleted: number;
  markedIncomplete: number;
  disabledExpired: boolean;
  errors: number;
  status: DiagnosticsStatus;
};
