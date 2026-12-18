import { getDbInstance } from "@/lib/db/core";
import { toNumber } from "@/shared/utils/numeric";

import { ORR_MACHINE_ID } from "./orrContracts";

/**
 * Usage feed for the OpenRussiaRouter subscription collector.
 *
 * ORR pulls token usage from a node through `GET /api/integrations/usage` and
 * rolls it up per subscription. Two decisions here are load-bearing:
 *
 * 1. **The window is half-open `(since, until]`.** The collector advances its
 *    watermark by re-reading the last 2 minutes (overlap) and de-duplicates by
 *    `usage_history.id`, so `since` is exclusive on purpose: a row exactly at the
 *    watermark was already handed over. `until` stays inclusive so the caller can
 *    page up to a bound it chose itself.
 *
 * 2. **The selection is filtered by `api_keys.machine_id = 'orr-node'`.** The
 *    subscription is shared with operator traffic on the same node: without this
 *    filter the feed mixes in foreign keys (the `opencode` key on Antigravity
 *    alone accounts for 3.31B tokens against 73.6M of ours). Only rows whose API
 *    key ORR pushed or adopted belong in the rollup.
 */
export interface OrrUsageRow {
  /** `usage_history.id` — the collector's de-duplication key. */
  id: number;
  connectionId: string;
  provider: string | null;
  model: string | null;
  accountLabel: string | null;
  apiKeyId: string | null;
  apiKeyName: string | null;
  tokensInput: number;
  tokensOutput: number;
  tokensCacheRead: number;
  tokensCacheCreation: number;
  tokensReasoning: number;
  success: boolean;
  status: string | null;
  usageProvenance: string | null;
  timestamp: string;
}

const DEFAULT_USAGE_LIMIT = 1000;
const MIN_USAGE_LIMIT = 1;
const MAX_USAGE_LIMIT = 10000;

function toNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Map one `usage_history` row onto the ORR contract.
 *
 * Failed rows are NOT dropped: `success: 0` with status `499` still consumed
 * upstream quota on the subscription even though nothing was billed to the
 * client, so it must reach the rollup with its tokens intact.
 *
 * Returns `null` when the row has no `connection_id` — ORR attributes usage to a
 * connection, and a row without one cannot be rolled up to a subscription.
 */
export function projectUsageRow(row: Record<string, unknown>): OrrUsageRow | null {
  const connectionId = toNullableString(row.connection_id);
  if (!connectionId) return null;

  return {
    id: toNumber(row.id),
    connectionId,
    provider: toNullableString(row.provider),
    model: toNullableString(row.model),
    accountLabel: toNullableString(row.account_label),
    apiKeyId: toNullableString(row.api_key_id),
    apiKeyName: toNullableString(row.api_key_name),
    tokensInput: toNumber(row.tokens_input),
    tokensOutput: toNumber(row.tokens_output),
    tokensCacheRead: toNumber(row.tokens_cache_read),
    tokensCacheCreation: toNumber(row.tokens_cache_creation),
    tokensReasoning: toNumber(row.tokens_reasoning),
    success: toNumber(row.success) === 1,
    status: toNullableString(row.status),
    usageProvenance: toNullableString(row.usage_provenance),
    timestamp: typeof row.timestamp === "string" ? row.timestamp : "",
  };
}

/**
 * Clamp the `limit` query parameter into `[1, 10000]`.
 *
 * Anything that is not a finite number (missing, empty, `abc`, `NaN`) falls back
 * to the default page size instead of failing the request — the collector's
 * paging stays usable even when it sends a malformed value.
 */
export function normalizeUsageLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_USAGE_LIMIT;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_USAGE_LIMIT;

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return DEFAULT_USAGE_LIMIT;

  const truncated = Math.trunc(parsed);
  if (truncated < MIN_USAGE_LIMIT) return MIN_USAGE_LIMIT;
  if (truncated > MAX_USAGE_LIMIT) return MAX_USAGE_LIMIT;
  return truncated;
}

/**
 * SQL for one page of the window.
 *
 * `usage_provenance` is selected only when the column actually exists on this
 * node (it arrives with migration `20261115112344_truthful_usage_evidence` /
 * `ensureUsageEvidenceSchema`), so an older database never fails the query.
 * Every value — machine id, bounds, limit — is a bound parameter; nothing from
 * the request is concatenated into the statement.
 */
export function buildUsageWindowSql(withUsageProvenance: boolean): string {
  return `SELECT
        u.id,
        u.connection_id,
        u.provider,
        u.model,
        u.account_label,
        u.api_key_id,
        u.api_key_name,
        u.tokens_input,
        u.tokens_output,
        u.tokens_cache_read,
        u.tokens_cache_creation,
        u.tokens_reasoning,
        u.success,
        u.status,
        ${withUsageProvenance ? "u.usage_provenance" : "NULL AS usage_provenance"},
        u.timestamp
      FROM usage_history u
      JOIN api_keys k ON k.id = u.api_key_id
      WHERE k.machine_id = ?
        AND u.timestamp > ?
        AND u.timestamp <= ?
      ORDER BY u.timestamp
      LIMIT ?`;
}

function hasUsageProvenanceColumn(): boolean {
  try {
    const columns = getDbInstance()
      .prepare<{ name?: string }>("PRAGMA table_info(usage_history)")
      .all();
    return columns.some((column) => column?.name === "usage_provenance");
  } catch {
    return false;
  }
}

/**
 * Read one page of ORR-owned usage in `(since, until]`, oldest first.
 *
 * Raw rows are returned on purpose: `projectUsageRow` is the single place that
 * decides what reaches the contract, and the route needs the last *read*
 * timestamp for the watermark even when a row is projected away.
 */
export function selectUsageWindow(
  since: string,
  until: string,
  limit: number
): Array<Record<string, unknown>> {
  const sql = buildUsageWindowSql(hasUsageProvenanceColumn());
  return getDbInstance()
    .prepare<Record<string, unknown>>(sql)
    .all(ORR_MACHINE_ID, since, until, limit);
}

/** Response envelope of `GET /api/integrations/usage`. */
export interface OrrUsagePage {
  rows: OrrUsageRow[];
  nextSince: string | null;
  fullPage: boolean;
}

/**
 * Project one SQL page onto the response envelope.
 *
 * `fullPage` is decided by what the SQL returned, NOT by how many rows survived
 * projection: `projectUsageRow` drops rows without a `connection_id`, so a page
 * of `limit` rows can project to fewer. Reporting `false` there would tell the
 * collector the window is exhausted while rows between the last read timestamp
 * and `until` were never handed over — and de-duplication by `usage_history.id`
 * cannot bring them back.
 *
 * `nextSince` likewise advances on the last row READ (including a projected-away
 * one), otherwise the watermark would never move past a dropped row and the
 * collector would loop on the same page.
 */
export function buildUsagePage(
  rawRows: ReadonlyArray<Record<string, unknown>>,
  limit: number
): OrrUsagePage {
  const rows: OrrUsageRow[] = [];
  let lastReadTimestamp: string | null = null;

  for (const raw of rawRows) {
    const timestamp = typeof raw.timestamp === "string" ? raw.timestamp : null;
    if (timestamp) lastReadTimestamp = timestamp;
    const projected = projectUsageRow(raw);
    if (projected) rows.push(projected);
  }

  return {
    rows,
    nextSince: lastReadTimestamp,
    fullPage: rawRows.length === limit,
  };
}
