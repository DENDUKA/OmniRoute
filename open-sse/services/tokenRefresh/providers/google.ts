// @ts-nocheck
// Extracted from open-sse/services/tokenRefresh.ts — see ../shared.ts for
// provenance notes (ported idea from KooshaPari's PR #7338, redone on tip).
import { OAUTH_ENDPOINTS } from "../../../config/constants.ts";
import { createAntigravityCliFetch } from "../../../utils/antigravityGoFetch.ts";
import {
  ensureAntigravityDiagnosticFetch,
  isAntigravityDiagnosticsEnabledForSend,
  runWithAntigravityRefreshContext,
} from "../../../utils/antigravityHttpDiagnostics.ts";
import { runCommittedWithProxyContext } from "../../../utils/proxyFetch.ts";
import { buildFormParams } from "../shared.ts";

type GoogleRefreshOptions = {
  provider?: string;
  clientProfile?: string | null;
  connectionId?: string | null;
};

function selectGoogleRefreshFetch(options?: GoogleRefreshOptions) {
  const provider = typeof options?.provider === "string" ? options.provider.toLowerCase() : "";
  const antigravity = provider === "antigravity" || provider === "agy";
  if (antigravity && options?.clientProfile === "cli") {
    return createAntigravityCliFetch("cli", {
      provider,
      connectionId: options?.connectionId ?? null,
    });
  }
  if (antigravity && isAntigravityDiagnosticsEnabledForSend()) {
    return ensureAntigravityDiagnosticFetch(fetch, {
      transport: "node_fetch",
      provider,
      connectionId: options?.connectionId ?? null,
    });
  }
  return fetch;
}

/**
 * Specialized refresh for Google providers (Gemini, Antigravity)
 */
export async function refreshGoogleToken(
  refreshToken,
  clientId,
  clientSecret,
  log,
  proxyConfig: unknown = null,
  options?: GoogleRefreshOptions
) {
  const provider = typeof options?.provider === "string" ? options.provider.toLowerCase() : "";
  const antigravity = provider === "antigravity" || provider === "agy";
  const googleFetch = selectGoogleRefreshFetch(options);
  const send = () =>
    runCommittedWithProxyContext(proxyConfig, () =>
      googleFetch(OAUTH_ENDPOINTS.google.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: buildFormParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
          client_secret: clientSecret,
        }),
      })
    );
  // A refresh invoked by a client request inherits that request's logicalId and noLog
  // policy from the enclosing diagnostic context. A standalone background refresh starts
  // an explicit background context with its own logical id.
  const response = antigravity
    ? await runWithAntigravityRefreshContext(
        {
          operation: "oauth_refresh",
          provider,
          connectionId: options?.connectionId ?? null,
        },
        send
      )
    : await send();

  if (!response.ok) {
    const errorText = await response.text();
    // Never copy the token endpoint's body into application logs: it can echo
    // the refresh token or client secret. The diagnostic journal stores the
    // full exchange only when explicitly enabled and allowed by noLog.
    log?.error?.("TOKEN_REFRESH", "Failed to refresh Google token", {
      status: response.status,
    });

    // Detect unrecoverable token (invalid_grant = revoked / expired refresh token)
    try {
      const errorBody = JSON.parse(errorText);
      if (errorBody.error === "invalid_grant") {
        log?.error?.("TOKEN_REFRESH", "Google refresh token invalid. Re-authentication required.", {
          provider: "google",
        });
        return { error: "unrecoverable_refresh_error", code: "invalid_grant" };
      }
    } catch {
      // not JSON — fall through
    }

    return null;
  }

  const tokens = await response.json();

  log?.info?.("TOKEN_REFRESH", "Successfully refreshed Google token", {
    hasNewAccessToken: !!tokens.access_token,
    hasNewRefreshToken: !!tokens.refresh_token,
    expiresIn: tokens.expires_in,
  });

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || refreshToken,
    expiresIn: tokens.expires_in,
  };
}
