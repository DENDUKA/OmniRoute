import { NextRequest, NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { createErrorResponse } from "@/lib/api/errorResponse";
import { antigravityHttpDiagnosticsErrorResponse } from "@/lib/api/antigravityHttpDiagnosticsErrors";
import { parseConfigBody } from "@/lib/api/antigravityHttpDiagnosticsParams";
import {
  getAntigravityHttpDiagnosticsStatus,
  updateAntigravityHttpDiagnosticsConfig,
} from "@/lib/db/antigravityHttpDiagnostics";

export const dynamic = "force-dynamic";

/** GET /api/diagnostics/antigravity-http/config — current journal configuration/status. */
export async function GET(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;
  try {
    return NextResponse.json(
      { data: getAntigravityHttpDiagnosticsStatus() },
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

/**
 * PUT /api/diagnostics/antigravity-http/config — enable/disable and adjust
 * mode lifetime, connection filter and storage limits. Unknown fields fail 400.
 */
export async function PUT(req: NextRequest) {
  const authError = await requireManagementAuth(req, {
    alwaysRequireAuth: true,
    requiredAccessTokenScope: "admin",
  });
  if (authError) return authError;

  let body: unknown;
  try {
    const text = await req.text();
    body = text.trim() ? JSON.parse(text) : {};
  } catch {
    return createErrorResponse({ status: 400, message: "Invalid JSON body" });
  }
  const parsed = parseConfigBody(body);
  if (!parsed.ok) {
    return createErrorResponse({
      status: 400,
      message: parsed.message,
      details: parsed.details,
    });
  }
  try {
    const status = updateAntigravityHttpDiagnosticsConfig(parsed.value);
    return NextResponse.json(
      { success: true, data: status },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return antigravityHttpDiagnosticsErrorResponse(error);
  }
}
