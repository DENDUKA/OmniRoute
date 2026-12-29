import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import {
  cleanupAntigravityHttpDiagnostics,
  getAntigravityHttpDiagnosticsStatus,
} from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/** POST /api/diagnostics/antigravity-http/cleanup — apply retention/stale cleanup now. */
export async function POST(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  try {
    const result = cleanupAntigravityHttpDiagnostics();
    const status = getAntigravityHttpDiagnosticsStatus();
    return NextResponse.json(
      { success: true, data: { ...result, status } },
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
