import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { getAntigravityHttpDiagnosticsStatus } from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/** GET /api/diagnostics/antigravity-http/status — journal state, limits and storage usage. */
export async function GET(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  try {
    const status = getAntigravityHttpDiagnosticsStatus();
    return NextResponse.json(
      { data: status },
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
