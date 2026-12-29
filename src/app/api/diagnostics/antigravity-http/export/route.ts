import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { antigravityHttpDiagnosticsErrorResponse } from "@/lib/api/antigravityHttpDiagnosticsErrors";
import { parseExportQuery } from "@/lib/api/antigravityHttpDiagnosticsParams";
import {
  ANTIGRAVITY_HTTP_DIAGNOSTICS_FORMAT_VERSION,
  listAntigravityHttpAttemptsForExport,
} from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/**
 * GET /api/diagnostics/antigravity-http/export — export full selected records
 * as a JSON attachment. Either `ids=a,b,c` (record id or attemptId, max 100) or
 * the same filters as /records (up to 1000 newest matching records).
 */
export async function GET(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  const url = new URL(req.url);
  const parsed = parseExportQuery(url.searchParams);
  if (!parsed.ok) {
    return createErrorResponse({ status: 400, message: parsed.message });
  }
  try {
    const records = listAntigravityHttpAttemptsForExport(parsed.filters, parsed.ids);
    const exportedAt = new Date().toISOString();
    const payload = {
      formatVersion: ANTIGRAVITY_HTTP_DIAGNOSTICS_FORMAT_VERSION,
      exportedAt,
      count: records.length,
      records,
    };
    const filename = `antigravity-http-diagnostics-${exportedAt.replace(/[:.]/g, "-")}.json`;
    return new NextResponse(JSON.stringify(payload), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return antigravityHttpDiagnosticsErrorResponse(error);
  }
}
