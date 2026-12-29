import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { antigravityHttpDiagnosticsErrorResponse } from "@/lib/api/antigravityHttpDiagnosticsErrors";
import { parseEnableBody } from "@/lib/api/antigravityHttpDiagnosticsParams";
import { updateAntigravityHttpDiagnosticsConfig } from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/**
 * POST /api/diagnostics/antigravity-http/enable — explicitly turn the journal
 * on. Body is optional; durationMinutes defaults to 60 when omitted.
 */
export async function POST(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;

  let body: unknown = {};
  try {
    const text = await req.text();
    if (text.trim()) body = JSON.parse(text);
  } catch {
    return createErrorResponse({ status: 400, message: "Invalid JSON body" });
  }
  const parsed = parseEnableBody(body);
  if (!parsed.ok) {
    return createErrorResponse({
      status: 400,
      message: parsed.message,
      details: parsed.details,
    });
  }
  try {
    const status = updateAntigravityHttpDiagnosticsConfig({
      ...parsed.value,
      enabled: true,
    });
    return NextResponse.json(
      { success: true, data: status },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return antigravityHttpDiagnosticsErrorResponse(error);
  }
}
