import { createErrorResponse } from "@/lib/api/errorResponse";
import { requireOrrNodeToken } from "@/lib/integrations/orrNodeToken";
import {
  buildUsagePage,
  normalizeUsageLimit,
  selectUsageWindow,
} from "@/lib/integrations/orrSubscriptionUsage";

/**
 * GET /api/integrations/usage?since=<iso>&until=<iso>&limit=<n>
 *
 * Feeds the OpenRussiaRouter subscription collector with token usage that is
 * attributable to ORR-owned API keys.
 *
 * `nextSince` is the newest timestamp actually READ, never "now": usage rows on
 * the node are written asynchronously (up to ~31 s after the request finished),
 * so a row with `timestamp = T` can still appear at `T + 31 s`. Advancing the
 * watermark to wall-clock time would silently skip those rows; the collector
 * re-reads a 2-minute overlap on top of the watermark and de-duplicates by
 * `usage_history.id`.
 *
 * The window itself is half-open `(since, until]` — see
 * `src/lib/integrations/orrSubscriptionUsage.ts` for why the filter on
 * `api_keys.machine_id` is mandatory.
 *
 * `fullPage` reports whether the SQL page was full, not how many rows survived
 * projection — see `buildUsagePage`.
 */
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const authError = requireOrrNodeToken(request);
  if (authError) return authError;

  const params = new URL(request.url).searchParams;
  const since = params.get("since")?.trim() ?? "";
  const until = params.get("until")?.trim() ?? "";
  if (!since || !until) {
    return createErrorResponse({
      status: 400,
      message: "since and until are required",
      type: "invalid_request",
    });
  }

  const limit = normalizeUsageLimit(params.get("limit"));

  let rawRows: Array<Record<string, unknown>>;
  try {
    rawRows = selectUsageWindow(since, until, limit);
  } catch {
    // Never surface the driver message: it carries table/column names and SQL
    // fragments. The node keeps the detail in its own logs; ORR gets a fixed text.
    return createErrorResponse({
      status: 500,
      message: "Failed to read usage window",
      type: "server_error",
    });
  }

  return Response.json(buildUsagePage(rawRows, limit));
}
