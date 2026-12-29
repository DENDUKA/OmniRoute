import {
  AntigravityHttpDiagnosticsContentUnavailableError,
  AntigravityHttpDiagnosticsEncryptionRequiredError,
} from "@/lib/db/antigravityHttpDiagnostics";
import { createErrorResponse } from "./errorResponse";

/**
 * Error envelope for the management-only Antigravity diagnostics API.
 * Encryption failures are configuration problems, never plaintext fallbacks.
 */
export function antigravityHttpDiagnosticsErrorResponse(error: unknown): Response {
  if (error instanceof TypeError) {
    return createErrorResponse({ status: 400, message: error.message });
  }
  if (error instanceof AntigravityHttpDiagnosticsEncryptionRequiredError) {
    return createErrorResponse({
      status: 409,
      message: error.message,
      type: "conflict",
      details: { code: error.code },
    });
  }
  if (error instanceof AntigravityHttpDiagnosticsContentUnavailableError) {
    return createErrorResponse({
      status: 503,
      message: error.message,
      type: "server_error",
      details: { code: error.code },
    });
  }
  return createErrorResponse({
    status: 503,
    message: "Diagnostics storage unavailable",
    type: "server_error",
  });
}
