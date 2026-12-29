/**
 * Thin client for the Antigravity HTTP diagnostics management API.
 *
 * All calls are same-origin, no-store and never log request or response
 * content. Error objects retain only the server's sanitized error envelope
 * fields; raw response bodies are never surfaced or written to console.
 */

import { buildExportSearchParams, buildRecordsSearchParams, type DiagnosticsQuery } from "./query";
import {
  REQUEST_BODY_CAPTURES,
  REQUEST_BODY_ENCODINGS,
  REQUEST_BODY_REASONS,
  REQUEST_BODY_STATUSES,
  type DiagnosticsAttemptDetail,
  type DiagnosticsAttemptSummary,
  type DiagnosticsCleanupResult,
  type DiagnosticsConfigPatch,
  type DiagnosticsListMeta,
  type DiagnosticsStatus,
} from "./types";

const REQUEST_BODY_STATUS_SET = new Set(REQUEST_BODY_STATUSES);
const REQUEST_BODY_REASON_SET = new Set(REQUEST_BODY_REASONS);
const REQUEST_BODY_ENCODING_SET = new Set(REQUEST_BODY_ENCODINGS);
const REQUEST_BODY_CAPTURE_SET = new Set(REQUEST_BODY_CAPTURES);

export const DIAGNOSTICS_API_BASE = "/api/diagnostics/antigravity-http";

export type ApiErrorCode =
  | "network_error"
  | "invalid_response"
  | "http_error"
  | "validation_error"
  | "auth_error"
  | "not_found"
  | "server_error";

export type ApiErrorDetail = { field?: string; message?: string };

export class DiagnosticsApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly serverMessage: string | null;
  readonly requestId: string | null;
  readonly details: ApiErrorDetail[];
  /** Machine-readable `error.details.code` from the API (for example storage_encryption_failed). */
  readonly serverCode: string | null;

  constructor(
    message: string,
    options: {
      status: number;
      code: ApiErrorCode;
      serverMessage?: string | null;
      requestId?: string | null;
      details?: ApiErrorDetail[];
      serverCode?: string | null;
    }
  ) {
    super(message);
    this.name = "DiagnosticsApiError";
    this.status = options.status;
    this.code = options.code;
    this.serverMessage = options.serverMessage ?? null;
    this.requestId = options.requestId ?? null;
    this.details = options.details ?? [];
    this.serverCode = options.serverCode ?? null;
  }
}

export function isAccessDenied(error: unknown): boolean {
  return (
    error instanceof DiagnosticsApiError &&
    (error.status === 401 || error.status === 403 || error.code === "auth_error")
  );
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

export function toApiError(error: unknown): DiagnosticsApiError {
  if (error instanceof DiagnosticsApiError) return error;
  if (isAbortError(error)) {
    return new DiagnosticsApiError("Request cancelled", {
      status: 0,
      code: "network_error",
    });
  }
  return new DiagnosticsApiError("Network request failed", {
    status: 0,
    code: "network_error",
  });
}

function sanitizeDetails(value: unknown): ApiErrorDetail[] {
  if (!Array.isArray(value)) return [];
  const out: ApiErrorDetail[] = [];
  for (const item of value.slice(0, 20)) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const detail: ApiErrorDetail = {};
    if (typeof record.field === "string") detail.field = record.field.slice(0, 200);
    if (typeof record.message === "string") detail.message = record.message.slice(0, 500);
    if (detail.field !== undefined || detail.message !== undefined) out.push(detail);
  }
  return out;
}

async function readErrorResponse(res: Response): Promise<DiagnosticsApiError> {
  let serverMessage: string | null = null;
  let requestId: string | null = null;
  let details: ApiErrorDetail[] = [];
  let serverCode: string | null = null;

  try {
    const payload: unknown = await res.json();
    if (typeof payload === "object" && payload !== null) {
      const body = payload as Record<string, unknown>;
      const error = body.error;
      if (typeof error === "object" && error !== null) {
        const envelope = error as Record<string, unknown>;
        if (typeof envelope.message === "string" && envelope.message.trim() !== "") {
          serverMessage = envelope.message.slice(0, 500);
        }
        if (
          typeof envelope.details === "object" &&
          envelope.details !== null &&
          !Array.isArray(envelope.details)
        ) {
          const rawCode = (envelope.details as Record<string, unknown>).code;
          if (typeof rawCode === "string" && rawCode.trim() !== "") {
            serverCode = rawCode.trim().slice(0, 100);
          }
        }
        details = sanitizeDetails(envelope.details);
      }
      if (typeof body.requestId === "string") requestId = body.requestId.slice(0, 200);
    }
  } catch {
    // Non-JSON error bodies contribute no message; never surface raw body text.
  }

  const code: ApiErrorCode =
    res.status === 401 || res.status === 403
      ? "auth_error"
      : res.status === 404
        ? "not_found"
        : res.status === 400
          ? "validation_error"
          : res.status >= 500
            ? "server_error"
            : "http_error";

  return new DiagnosticsApiError(serverMessage ?? `HTTP ${res.status}`, {
    status: res.status,
    code,
    serverMessage,
    requestId,
    details,
    serverCode,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): DiagnosticsApiError {
  return new DiagnosticsApiError("Unexpected diagnostics response", {
    status: 0,
    code: "invalid_response",
  });
}

async function requestJson(
  path: string,
  init: RequestInit = {},
  signal?: AbortSignal
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      signal,
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw toApiError(error);
  }
  if (!res.ok) throw await readErrorResponse(res);
  try {
    return await res.json();
  } catch {
    throw invalidResponse();
  }
}

function validateStatusPayload(payload: unknown): DiagnosticsStatus {
  if (!isRecord(payload) || !isRecord(payload.data)) throw invalidResponse();
  const data = payload.data;
  if (
    typeof data.enabled !== "boolean" ||
    typeof data.active !== "boolean" ||
    !isRecord(data.limits) ||
    !isRecord(data.usage) ||
    !isRecord(data.counters) ||
    !isRecord(data.storageEncryption) ||
    typeof data.storageEncryption.keyAvailable !== "boolean" ||
    typeof data.storageEncryption.legacyPlaintextRecords !== "number" ||
    !isRecord(data.supported) ||
    !Array.isArray(data.supported.operations) ||
    !Array.isArray(data.supported.requestBodyStatuses) ||
    !Array.isArray(data.supported.requestBodyReasons) ||
    !Array.isArray(data.supported.requestBodyEncodings) ||
    !Array.isArray(data.supported.requestBodyCaptures)
  ) {
    throw invalidResponse();
  }
  return data as unknown as DiagnosticsStatus;
}

function validateSummary(value: unknown): DiagnosticsAttemptSummary {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.attemptId !== "string" ||
    typeof value.logicalId !== "string" ||
    typeof value.operation !== "string" ||
    typeof value.state !== "string" ||
    typeof value.outcome !== "string" ||
    typeof value.requestBodyStatus !== "string" ||
    !REQUEST_BODY_STATUS_SET.has(value.requestBodyStatus) ||
    !(
      value.requestBodyReason === null ||
      (typeof value.requestBodyReason === "string" &&
        REQUEST_BODY_REASON_SET.has(value.requestBodyReason))
    ) ||
    !(
      value.requestBodyEncoding === null ||
      (typeof value.requestBodyEncoding === "string" &&
        REQUEST_BODY_ENCODING_SET.has(value.requestBodyEncoding))
    ) ||
    !(
      value.requestBodyCapture === null ||
      (typeof value.requestBodyCapture === "string" &&
        REQUEST_BODY_CAPTURE_SET.has(value.requestBodyCapture))
    )
  ) {
    throw invalidResponse();
  }
  return value as unknown as DiagnosticsAttemptSummary;
}

function validateListMeta(
  value: unknown,
  fallbackLimit: number,
  fallbackOffset: number
): DiagnosticsListMeta {
  if (!isRecord(value)) {
    return { total: 0, limit: fallbackLimit, offset: fallbackOffset, order: "desc" };
  }
  return {
    total: typeof value.total === "number" ? value.total : 0,
    limit: typeof value.limit === "number" ? value.limit : fallbackLimit,
    offset: typeof value.offset === "number" ? value.offset : fallbackOffset,
    order: value.order === "asc" ? "asc" : "desc",
  };
}

export async function fetchDiagnosticsStatus(signal?: AbortSignal): Promise<DiagnosticsStatus> {
  const payload = await requestJson(`${DIAGNOSTICS_API_BASE}/status`, { method: "GET" }, signal);
  return validateStatusPayload(payload);
}

export async function fetchDiagnosticsRecords(
  query: DiagnosticsQuery,
  signal?: AbortSignal
): Promise<{ records: DiagnosticsAttemptSummary[]; meta: DiagnosticsListMeta }> {
  const params = buildRecordsSearchParams(query);
  const payload = await requestJson(
    `${DIAGNOSTICS_API_BASE}/records?${params.toString()}`,
    { method: "GET" },
    signal
  );
  if (!isRecord(payload) || !Array.isArray(payload.data)) throw invalidResponse();
  const records = payload.data.map(validateSummary);
  const meta = validateListMeta(payload.meta, query.limit, query.offset);
  return { records, meta };
}

export async function fetchDiagnosticsRecord(
  id: string,
  signal?: AbortSignal
): Promise<DiagnosticsAttemptDetail> {
  const payload = await requestJson(
    `${DIAGNOSTICS_API_BASE}/records/${encodeURIComponent(id)}`,
    { method: "GET" },
    signal
  );
  if (!isRecord(payload) || !isRecord(payload.data)) throw invalidResponse();
  validateSummary(payload.data);
  return payload.data as unknown as DiagnosticsAttemptDetail;
}

export async function enableAntigravityHttpDiagnostics(
  durationMinutes?: number
): Promise<DiagnosticsStatus> {
  const body = durationMinutes === undefined ? {} : { durationMinutes };
  const payload = await requestJson(`${DIAGNOSTICS_API_BASE}/enable`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return validateStatusPayload(payload);
}

export async function disableAntigravityHttpDiagnostics(): Promise<DiagnosticsStatus> {
  const payload = await requestJson(`${DIAGNOSTICS_API_BASE}/disable`, { method: "POST" });
  return validateStatusPayload(payload);
}

export async function updateAntigravityHttpDiagnosticsConfig(
  patch: DiagnosticsConfigPatch
): Promise<DiagnosticsStatus> {
  const payload = await requestJson(`${DIAGNOSTICS_API_BASE}/config`, {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  return validateStatusPayload(payload);
}

export async function cleanupAntigravityHttpDiagnostics(): Promise<DiagnosticsCleanupResult> {
  const payload = await requestJson(`${DIAGNOSTICS_API_BASE}/cleanup`, { method: "POST" });
  if (!isRecord(payload) || !isRecord(payload.data)) throw invalidResponse();
  const data = payload.data;
  if (
    typeof data.deleted !== "number" ||
    typeof data.markedIncomplete !== "number" ||
    typeof data.disabledExpired !== "boolean" ||
    typeof data.errors !== "number"
  ) {
    throw invalidResponse();
  }
  const status = validateStatusPayload({ data: data.status });
  return {
    deleted: data.deleted,
    markedIncomplete: data.markedIncomplete,
    disabledExpired: data.disabledExpired,
    errors: data.errors,
    status,
  };
}

export async function clearAntigravityHttpDiagnosticsRecords(): Promise<{
  deleted: number;
  status: DiagnosticsStatus;
}> {
  const payload = await requestJson(`${DIAGNOSTICS_API_BASE}/records`, { method: "DELETE" });
  if (!isRecord(payload) || !isRecord(payload.data)) throw invalidResponse();
  if (typeof payload.data.deleted !== "number") throw invalidResponse();
  const status = validateStatusPayload({ data: payload.data.status });
  return { deleted: payload.data.deleted, status };
}

export type DiagnosticsExportFile = { blob: Blob; filename: string };

function filenameFromDisposition(header: string | null): string {
  const fallback = "antigravity-http-diagnostics.json";
  if (!header) return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  if (!match) return fallback;
  const candidate = match[1].trim();
  if (
    candidate === "" ||
    candidate.length > 200 ||
    /[\\/:*?"<>|\u0000-\u001f]/.test(candidate) ||
    candidate.includes("..")
  ) {
    return fallback;
  }
  return candidate;
}

export async function exportAntigravityHttpDiagnostics(
  ids: readonly string[]
): Promise<DiagnosticsExportFile> {
  if (ids.length === 0) {
    throw new DiagnosticsApiError("Select at least one record to export", {
      status: 0,
      code: "validation_error",
    });
  }
  const params = buildExportSearchParams(ids);
  let res: Response;
  try {
    res = await fetch(`${DIAGNOSTICS_API_BASE}/export?${params.toString()}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    throw toApiError(error);
  }
  if (!res.ok) throw await readErrorResponse(res);
  const blob = await res.blob();
  return {
    blob,
    filename: filenameFromDisposition(res.headers?.get("Content-Disposition") ?? null),
  };
}

/** Trigger a browser download for an already-fetched export blob and revoke the URL. */
export function downloadExportFile(file: DiagnosticsExportFile): void {
  const url = URL.createObjectURL(file.blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.filename;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
