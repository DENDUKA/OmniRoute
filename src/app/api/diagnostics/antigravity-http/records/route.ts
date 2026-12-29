import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { antigravityHttpDiagnosticsErrorResponse } from "@/lib/api/antigravityHttpDiagnosticsErrors";
import { parseRecordListQuery } from "@/lib/api/antigravityHttpDiagnosticsParams";
import {
  clearAntigravityHttpDiagnosticsRecords,
  getAntigravityHttpDiagnosticsStatus,
  listAntigravityHttpAttempts,
} from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/**
 * GET /api/diagnostics/antigravity-http/records — list physical attempts.
 * Supports filters operation, connectionId, status, outcome, state, logicalId,
 * attemptId, model, background, noLog, from, to; paging limit/offset; order.
 * List rows omit headers/bodies/fragments (fetch /records/{id} for the full row).
 */
export async function GET(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  const url = new URL(req.url);
  const parsed = parseRecordListQuery(url.searchParams);
  if (!parsed.ok) {
    return createErrorResponse({ status: 400, message: parsed.message });
  }
  try {
    const result = listAntigravityHttpAttempts(parsed.value.filters, {
      limit: parsed.value.limit,
      offset: parsed.value.offset,
    });
    return NextResponse.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return antigravityHttpDiagnosticsErrorResponse(error);
  }
}

/** DELETE /api/diagnostics/antigravity-http/records — clear every stored record. */
export async function DELETE(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  try {
    const deleted = clearAntigravityHttpDiagnosticsRecords();
    return NextResponse.json(
      {
        success: true,
        data: { deleted, status: getAntigravityHttpDiagnosticsStatus() },
      },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return createErrorResponse({
      status: 503,
      message: "Diagnostics storage unavailable",
      type: "server_error",
    });
  }
}
