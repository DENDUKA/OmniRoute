import { z } from "zod";
import {
  ANTIGRAVITY_HTTP_OPERATIONS,
  ANTIGRAVITY_HTTP_OUTCOMES,
  ANTIGRAVITY_HTTP_RECORD_STATES,
  type AntigravityHttpAttemptFilters,
} from "@/lib/db/antigravityHttpDiagnostics";

export const ANTIGRAVITY_DIAGNOSTICS_MAX_LIMIT = 200;
export const ANTIGRAVITY_DIAGNOSTICS_MAX_EXPORT_IDS = 100;

/**
 * Result shapes carry the opposite branch's fields as optional `undefined` so
 * callers type-check under `strictNullChecks: false` (tsconfig.build.json),
 * where boolean-literal discriminants do not narrow unions.
 */
export type AntigravityDiagnosticsParseSuccess<T> = {
  ok: true;
  value: T;
  message?: undefined;
  details?: undefined;
};

export type AntigravityDiagnosticsParseFailure = {
  ok: false;
  message: string;
  details?: unknown;
  value?: undefined;
};

export type AntigravityDiagnosticsParseResult<T> =
  | AntigravityDiagnosticsParseSuccess<T>
  | AntigravityDiagnosticsParseFailure;

type ScalarParseSuccess<T> = {
  ok: true;
  value?: T;
  message?: undefined;
};

type ScalarParseFailure = {
  ok: false;
  message: string;
  value?: undefined;
};

type ScalarParseResult<T> = ScalarParseSuccess<T> | ScalarParseFailure;

const OPERATION_SET = new Set<string>(ANTIGRAVITY_HTTP_OPERATIONS);
const OUTCOME_SET = new Set<string>(ANTIGRAVITY_HTTP_OUTCOMES);
const STATE_SET = new Set<string>(ANTIGRAVITY_HTTP_RECORD_STATES);

const configFieldsSchema = z
  .object({
    durationMinutes: z.number().int().min(1).max(1_440).optional(),
    connectionIds: z.array(z.string().trim().min(1).max(200)).max(100).nullable().optional(),
    maxRecordBytes: z.number().int().min(1_024).max(8_388_608).optional(),
    maxTotalBytes: z.number().int().min(1_024).max(536_870_912).optional(),
    maxRecords: z.number().int().min(1).max(100_000).optional(),
    retentionMs: z.number().int().min(60_000).max(2_592_000_000).optional(),
    maxStreamFragments: z.number().int().min(1).max(10_000).optional(),
  })
  .strict();

export const antigravityDiagnosticsConfigSchema = configFieldsSchema
  .extend({ enabled: z.boolean().optional() })
  .strict();

export type AntigravityDiagnosticsConfigInput = z.infer<typeof antigravityDiagnosticsConfigSchema>;

export function parseConfigBody(
  body: unknown
): AntigravityDiagnosticsParseResult<AntigravityDiagnosticsConfigInput> {
  const result = antigravityDiagnosticsConfigSchema.safeParse(body);
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    message: "Invalid diagnostics configuration",
    details: result.error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  };
}

export function parseEnableBody(
  body: unknown
): AntigravityDiagnosticsParseResult<z.infer<typeof configFieldsSchema>> {
  const result = configFieldsSchema.safeParse(body ?? {});
  if (result.success) return { ok: true, value: result.data };
  return {
    ok: false,
    message: "Invalid diagnostics configuration",
    details: result.error.issues.map((issue) => ({
      field: issue.path.join("."),
      message: issue.message,
    })),
  };
}

function parseCsv(raw: string | null): string[] | null {
  if (raw === null) return null;
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? values : null;
}

function parseTimestamp(raw: string | null, name: string): ScalarParseResult<number> {
  if (raw === null || raw === "") return { ok: true };
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      return { ok: false, message: `${name} must be a valid timestamp` };
    }
    return { ok: true, value };
  }
  const value = Date.parse(raw);
  if (!Number.isFinite(value) || value < 0) {
    return { ok: false, message: `${name} must be an ISO-8601 timestamp or epoch milliseconds` };
  }
  return { ok: true, value };
}

function parseBoolean(raw: string | null, name: string): ScalarParseResult<boolean> {
  if (raw === null || raw === "") return { ok: true };
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1") return { ok: true, value: true };
  if (lower === "false" || lower === "0") return { ok: true, value: false };
  return { ok: false, message: `${name} must be true or false` };
}

export type ParsedRecordQuery = {
  filters: AntigravityHttpAttemptFilters;
  limit: number;
  offset: number;
};

export function parseRecordListQuery(
  searchParams: URLSearchParams
): AntigravityDiagnosticsParseResult<ParsedRecordQuery> {
  const filters: AntigravityHttpAttemptFilters = {};

  const operations = parseCsv(searchParams.get("operation"));
  if (operations) {
    if (operations.length > 50 || operations.some((op) => !OPERATION_SET.has(op))) {
      return { ok: false, message: "operation must be one or more supported operations" };
    }
    filters.operations = operations;
  }

  const connectionIds = parseCsv(searchParams.get("connectionId"));
  if (connectionIds) {
    if (connectionIds.length > 50 || connectionIds.some((id) => id.length > 200)) {
      return { ok: false, message: "connectionId filter is too large" };
    }
    filters.connectionIds = connectionIds;
  }

  const statuses = parseCsv(searchParams.get("status"));
  if (statuses) {
    const values: number[] = [];
    for (const raw of statuses) {
      if (!/^\d+$/.test(raw)) {
        return { ok: false, message: "status must be an integer HTTP status" };
      }
      const value = Number(raw);
      if (value < 100 || value > 599) {
        return { ok: false, message: "status must be between 100 and 599" };
      }
      values.push(value);
    }
    filters.statuses = values;
  }

  const outcomes = parseCsv(searchParams.get("outcome"));
  if (outcomes) {
    if (outcomes.some((outcome) => !OUTCOME_SET.has(outcome))) {
      return { ok: false, message: "outcome contains an unsupported value" };
    }
    filters.outcomes = outcomes;
  }

  const states = parseCsv(searchParams.get("state"));
  if (states) {
    if (states.some((state) => !STATE_SET.has(state))) {
      return { ok: false, message: "state contains an unsupported value" };
    }
    filters.states = states;
  }

  const logicalId = searchParams.get("logicalId");
  if (logicalId !== null && logicalId !== "") {
    if (logicalId.length > 200) return { ok: false, message: "logicalId is too long" };
    filters.logicalId = logicalId;
  }

  const attemptId = searchParams.get("attemptId");
  if (attemptId !== null && attemptId !== "") {
    if (attemptId.length > 200) return { ok: false, message: "attemptId is too long" };
    filters.attemptId = attemptId;
  }

  const model = searchParams.get("model");
  if (model !== null && model !== "") {
    if (model.length > 200) return { ok: false, message: "model is too long" };
    filters.model = model;
  }

  const background = parseBoolean(searchParams.get("background"), "background");
  if (!background.ok) return { ok: false, message: background.message };
  if (background.value !== undefined) filters.background = background.value;

  const noLog = parseBoolean(searchParams.get("noLog"), "noLog");
  if (!noLog.ok) return { ok: false, message: noLog.message };
  if (noLog.value !== undefined) filters.noLog = noLog.value;

  const from = parseTimestamp(searchParams.get("from"), "from");
  if (!from.ok) return { ok: false, message: from.message };
  if (from.value !== undefined) filters.from = from.value;

  const to = parseTimestamp(searchParams.get("to"), "to");
  if (!to.ok) return { ok: false, message: to.message };
  if (to.value !== undefined) filters.to = to.value;

  if (filters.from !== undefined && filters.to !== undefined && filters.from > filters.to) {
    return { ok: false, message: "from must be earlier than or equal to to" };
  }

  const rawOrder = (searchParams.get("order") || "").trim().toLowerCase();
  if (rawOrder === "asc") filters.order = "asc";
  else if (rawOrder === "desc" || rawOrder === "") filters.order = "desc";
  else return { ok: false, message: "order must be asc or desc" };

  const rawLimit = searchParams.get("limit");
  let limit = 50;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^-?\d+$/.test(rawLimit)) return { ok: false, message: "limit must be an integer" };
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > ANTIGRAVITY_DIAGNOSTICS_MAX_LIMIT) {
      return {
        ok: false,
        message: `limit must be between 1 and ${ANTIGRAVITY_DIAGNOSTICS_MAX_LIMIT}`,
      };
    }
  }

  const rawOffset = searchParams.get("offset");
  let offset = 0;
  if (rawOffset !== null && rawOffset !== "") {
    if (!/^\d+$/.test(rawOffset)) return { ok: false, message: "offset must be an integer" };
    offset = Number(rawOffset);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return { ok: false, message: "offset must be a non-negative integer" };
    }
  }

  return { ok: true, value: { filters, limit, offset } };
}

export type ParsedExportQuery = {
  ok: true;
  ids?: string[];
  filters: AntigravityHttpAttemptFilters;
  value?: undefined;
  message?: undefined;
  details?: undefined;
};

export function parseExportQuery(
  searchParams: URLSearchParams
): ParsedExportQuery | AntigravityDiagnosticsParseFailure {
  const rawIds = parseCsv(searchParams.get("ids"));
  if (rawIds) {
    if (rawIds.length > ANTIGRAVITY_DIAGNOSTICS_MAX_EXPORT_IDS) {
      return {
        ok: false,
        message: `At most ${ANTIGRAVITY_DIAGNOSTICS_MAX_EXPORT_IDS} ids may be exported at once`,
      };
    }
    if (rawIds.some((id) => id.length > 200))
      return { ok: false, message: "ids contains an overlong id" };
    return { ok: true, ids: rawIds, filters: {} };
  }
  const parsed = parseRecordListQuery(searchParams);
  if (!parsed.ok) return { ok: false, message: parsed.message, details: parsed.details };
  return { ok: true, filters: parsed.value.filters };
}
