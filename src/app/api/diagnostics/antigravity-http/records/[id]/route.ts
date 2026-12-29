import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { antigravityHttpDiagnosticsErrorResponse } from "@/lib/api/antigravityHttpDiagnosticsErrors";
import { getAntigravityHttpAttempt } from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/**
 * GET /api/diagnostics/antigravity-http/records/{id} — full physical attempt:
 * unmasked request/response headers, request/response body or SSE fragments,
 * error, timing, observation point and transport. `id` may be the record id or
 * the physical attemptId.
 */
export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  const { id } = await context.params;
  if (typeof id !== "string" || !id.trim()) {
    return createErrorResponse({ status: 400, message: "Record id is required" });
  }
  try {
    const record = getAntigravityHttpAttempt(id);
    if (!record) {
      return createErrorResponse({ status: 404, message: "Record not found", type: "not_found" });
    }
    return NextResponse.json(
      { data: record },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return antigravityHttpDiagnosticsErrorResponse(error);
  }
}
