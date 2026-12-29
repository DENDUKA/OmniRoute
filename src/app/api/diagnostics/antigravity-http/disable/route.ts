import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { updateAntigravityHttpDiagnosticsConfig } from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/** POST /api/diagnostics/antigravity-http/disable — stop collecting new records. */
export async function POST(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  try {
    const status = updateAntigravityHttpDiagnosticsConfig({ enabled: false });
    return NextResponse.json(
      { success: true, data: status },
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
