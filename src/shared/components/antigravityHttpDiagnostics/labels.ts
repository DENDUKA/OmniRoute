/** Static i18n key maps for contract enums (unknown values fall back to the raw value). */

const STATE_KEYS: Record<string, string> = {
  in_progress: "state_in_progress",
  complete: "state_complete",
  truncated: "state_truncated",
  skipped: "state_skipped",
  incomplete: "state_incomplete",
};

const OUTCOME_KEYS: Record<string, string> = {
  in_progress: "outcome_in_progress",
  success: "outcome_success",
  http_error: "outcome_http_error",
  transport_error: "outcome_transport_error",
  timeout: "outcome_timeout",
  cancelled: "outcome_cancelled",
  incomplete: "outcome_incomplete",
};

const OBSERVATION_KEYS: Record<string, string> = {
  application_before_transport: "observationApplicationBeforeTransport",
  transport_bridge_request: "observationTransportBridgeRequest",
};

const OBSERVATION_DESCRIPTION_KEYS: Record<string, string> = {
  application_before_transport: "observationApplicationBeforeTransportDescription",
  transport_bridge_request: "observationTransportBridgeRequestDescription",
};

const TRANSPORT_KEYS: Record<string, string> = {
  node_fetch: "transportNodeFetch",
  antigravity_go_tls: "transportAntigravityGoTls",
  injected_fetch: "transportInjectedFetch",
};

const REQUEST_BODY_STATUS_KEYS: Record<string, string> = {
  pending: "requestBodyStatus_pending",
  captured: "requestBodyStatus_captured",
  truncated: "requestBodyStatus_truncated",
  not_present: "requestBodyStatus_not_present",
  unavailable: "requestBodyStatus_unavailable",
  incomplete: "requestBodyStatus_incomplete",
  skipped: "requestBodyStatus_skipped",
};

const REQUEST_BODY_REASON_KEYS: Record<string, string> = {
  no_log: "requestBodyReason_no_log",
  max_record_bytes: "requestBodyReason_max_record_bytes",
  request_body_used: "requestBodyReason_request_body_used",
  unsupported_body_type: "requestBodyReason_unsupported_body_type",
  body_read_failed: "requestBodyReason_body_read_failed",
  body_serialization_failed: "requestBodyReason_body_serialization_failed",
  legacy_not_recorded: "requestBodyReason_legacy_not_recorded",
  stream_error: "requestBodyReason_stream_error",
  stream_cancelled: "requestBodyReason_stream_cancelled",
  stream_not_consumed: "requestBodyReason_stream_not_consumed",
  transport_error: "requestBodyReason_transport_error",
};

const REQUEST_BODY_ENCODING_KEYS: Record<string, string> = {
  utf8: "requestBodyEncoding_utf8",
  base64: "requestBodyEncoding_base64",
};

const REQUEST_BODY_ENCODING_BADGE_KEYS: Record<string, string> = {
  utf8: "requestBodyEncodingBadge_utf8",
  base64: "requestBodyEncodingBadge_base64",
};

const REQUEST_BODY_CAPTURE_KEYS: Record<string, string> = {
  exact: "requestBodyCapture_exact",
  reconstructed: "requestBodyCapture_reconstructed",
  legacy: "requestBodyCapture_legacy",
};

const REQUEST_BODY_CAPTURE_BADGE_KEYS: Record<string, string> = {
  exact: "requestBodyCaptureBadge_exact",
  reconstructed: "requestBodyCaptureBadge_reconstructed",
  legacy: "requestBodyCaptureBadge_legacy",
};

export function stateLabelKey(state: string): string {
  return STATE_KEYS[state] ?? "";
}

export function outcomeLabelKey(outcome: string): string {
  return OUTCOME_KEYS[outcome] ?? "";
}

export function observationLabelKey(point: string): string {
  return OBSERVATION_KEYS[point] ?? "";
}

export function observationDescriptionKey(point: string): string {
  return OBSERVATION_DESCRIPTION_KEYS[point] ?? "";
}

export function transportLabelKey(transport: string): string {
  return TRANSPORT_KEYS[transport] ?? "";
}

export function requestBodyStatusLabelKey(status: string): string {
  return REQUEST_BODY_STATUS_KEYS[status] ?? "";
}

export function requestBodyReasonLabelKey(reason: string | null | undefined): string {
  if (!reason) return "";
  return REQUEST_BODY_REASON_KEYS[reason] ?? "";
}

export function requestBodyEncodingLabelKey(encoding: string | null | undefined): string {
  if (!encoding) return "";
  return REQUEST_BODY_ENCODING_KEYS[encoding] ?? "";
}

export function requestBodyEncodingBadgeKey(encoding: string | null | undefined): string {
  if (!encoding) return "";
  return REQUEST_BODY_ENCODING_BADGE_KEYS[encoding] ?? "";
}

export function requestBodyCaptureLabelKey(capture: string | null | undefined): string {
  if (!capture) return "";
  return REQUEST_BODY_CAPTURE_KEYS[capture] ?? "";
}

export function requestBodyCaptureBadgeKey(capture: string | null | undefined): string {
  if (!capture) return "";
  return REQUEST_BODY_CAPTURE_BADGE_KEYS[capture] ?? "";
}
