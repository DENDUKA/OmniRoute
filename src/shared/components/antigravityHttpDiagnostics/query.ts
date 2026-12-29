/**
 * Pure query helpers for the Antigravity HTTP diagnostics panel.
 *
 * Kept free of React and network imports so route tests can exercise the exact
 * query-string contract the stored API exposes.
 */

export type DiagnosticsQuery = {
  operation: string;
  connectionId: string;
  status: string;
  state: string;
  outcome: string;
  background: "" | "true" | "false";
  noLog: "" | "true" | "false";
  logicalId: string;
  model: string;
  fromIso: string;
  toIso: string;
  order: "asc" | "desc";
  limit: number;
  offset: number;
};

export type RecordsFilterDraft = {
  operation: string;
  connectionId: string;
  status: string;
  state: string;
  outcome: string;
  background: "" | "true" | "false";
  noLog: "" | "true" | "false";
  logicalId: string;
  model: string;
  from: string;
  to: string;
  order: "asc" | "desc";
  limit: number;
};

export type FilterValidationKey =
  "statusInvalid" | "fromInvalid" | "toInvalid" | "rangeInvalid" | "limitInvalid";

export const DEFAULT_FILTER_DRAFT: RecordsFilterDraft = {
  operation: "",
  connectionId: "",
  status: "",
  state: "",
  outcome: "",
  background: "",
  noLog: "",
  logicalId: "",
  model: "",
  from: "",
  to: "",
  order: "desc",
  limit: 50,
};

export const DEFAULT_QUERY: DiagnosticsQuery = {
  operation: "",
  connectionId: "",
  status: "",
  state: "",
  outcome: "",
  background: "",
  noLog: "",
  logicalId: "",
  model: "",
  fromIso: "",
  toIso: "",
  order: "desc",
  limit: 50,
  offset: 0,
};

export const FILTER_LIMIT_OPTIONS = [25, 50, 100, 200] as const;
export const EXPORT_SELECTION_LIMIT = 100;

/** Convert a filter draft into the API query, validating the user-editable bits. */
export function draftToQuery(
  draft: RecordsFilterDraft
): { ok: true; query: DiagnosticsQuery } | { ok: false; error: FilterValidationKey } {
  const status = draft.status.trim();
  if (status !== "" && (!/^\d{3}$/.test(status) || Number(status) < 100 || Number(status) > 599)) {
    return { ok: false, error: "statusInvalid" };
  }

  let fromIso = "";
  if (draft.from.trim() !== "") {
    const parsed = new Date(draft.from);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: "fromInvalid" };
    fromIso = parsed.toISOString();
  }

  let toIso = "";
  if (draft.to.trim() !== "") {
    const parsed = new Date(draft.to);
    if (Number.isNaN(parsed.getTime())) return { ok: false, error: "toInvalid" };
    toIso = parsed.toISOString();
  }

  if (fromIso !== "" && toIso !== "" && Date.parse(fromIso) > Date.parse(toIso)) {
    return { ok: false, error: "rangeInvalid" };
  }

  const limit = Number(draft.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    return { ok: false, error: "limitInvalid" };
  }

  return {
    ok: true,
    query: {
      operation: draft.operation.trim(),
      connectionId: draft.connectionId.trim(),
      status,
      state: draft.state.trim(),
      outcome: draft.outcome.trim(),
      background: draft.background,
      noLog: draft.noLog,
      logicalId: draft.logicalId.trim(),
      model: draft.model.trim(),
      fromIso,
      toIso,
      order: draft.order === "asc" ? "asc" : "desc",
      limit,
      offset: 0,
    },
  };
}

/** Query parameters for `GET /api/diagnostics/antigravity-http/records`. */
export function buildRecordsSearchParams(query: DiagnosticsQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.operation.trim() !== "") params.set("operation", query.operation.trim());
  if (query.connectionId.trim() !== "") params.set("connectionId", query.connectionId.trim());
  if (query.status.trim() !== "") params.set("status", query.status.trim());
  if (query.state.trim() !== "") params.set("state", query.state.trim());
  if (query.outcome.trim() !== "") params.set("outcome", query.outcome.trim());
  if (query.background !== "") params.set("background", query.background);
  if (query.noLog !== "") params.set("noLog", query.noLog);
  if (query.logicalId.trim() !== "") params.set("logicalId", query.logicalId.trim());
  if (query.model.trim() !== "") params.set("model", query.model.trim());
  if (query.fromIso !== "") params.set("from", query.fromIso);
  if (query.toIso !== "") params.set("to", query.toIso);
  if (query.order === "asc" || query.order === "desc") params.set("order", query.order);
  params.set("limit", String(query.limit));
  params.set("offset", String(query.offset));
  return params;
}

/** Query parameters for `GET /api/diagnostics/antigravity-http/export?ids=...`. */
export function buildExportSearchParams(ids: readonly string[]): URLSearchParams {
  const params = new URLSearchParams();
  params.set("ids", ids.join(","));
  return params;
}

/** True when any user-facing filter narrows the attempt list. */
export function isQueryFiltered(query: DiagnosticsQuery): boolean {
  return (
    query.operation.trim() !== "" ||
    query.connectionId.trim() !== "" ||
    query.status.trim() !== "" ||
    query.state.trim() !== "" ||
    query.outcome.trim() !== "" ||
    query.background !== "" ||
    query.noLog !== "" ||
    query.logicalId.trim() !== "" ||
    query.model.trim() !== "" ||
    query.fromIso !== "" ||
    query.toIso !== ""
  );
}

export function hasFilters(draft: RecordsFilterDraft): boolean {
  return (
    draft.operation.trim() !== "" ||
    draft.connectionId.trim() !== "" ||
    draft.status.trim() !== "" ||
    draft.state.trim() !== "" ||
    draft.outcome.trim() !== "" ||
    draft.background !== "" ||
    draft.noLog !== "" ||
    draft.logicalId.trim() !== "" ||
    draft.model.trim() !== "" ||
    draft.from.trim() !== "" ||
    draft.to.trim() !== ""
  );
}
