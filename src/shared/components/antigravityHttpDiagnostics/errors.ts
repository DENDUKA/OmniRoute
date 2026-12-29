import type { DiagnosticsApiError } from "./api";

export type ApiErrorTextLabels = {
  network: string;
  invalidResponse: string;
  fallback: string;
  notFound?: string;
  keyMissing?: string;
  encryptionFailed?: string;
  legacyPlaintext?: string;
};

/** True when the API refused to return content because at-rest encryption is unavailable. */
export function isStorageContentError(error: DiagnosticsApiError): boolean {
  return (
    error.serverCode === "storage_encryption_key_missing" ||
    error.serverCode === "storage_encryption_failed" ||
    error.serverCode === "legacy_plaintext"
  );
}

/** Translate an API error into safe UI copy; never exposes raw response bodies. */
export function describeApiError(error: DiagnosticsApiError, labels: ApiErrorTextLabels): string {
  if (error.code === "network_error") return labels.network;
  if (error.code === "invalid_response") return labels.invalidResponse;
  if (error.serverCode === "storage_encryption_key_missing" && labels.keyMissing) {
    return labels.keyMissing;
  }
  if (error.serverCode === "storage_encryption_failed" && labels.encryptionFailed) {
    return labels.encryptionFailed;
  }
  if (error.serverCode === "legacy_plaintext" && labels.legacyPlaintext) {
    return labels.legacyPlaintext;
  }
  if (error.status === 404 && labels.notFound) return labels.notFound;
  const detail = error.details
    .map((item) => item.message ?? "")
    .filter((message) => message.trim() !== "")
    .join("; ");
  if (error.serverMessage && detail) return `${error.serverMessage}: ${detail}`;
  if (error.serverMessage) return error.serverMessage;
  return labels.fallback;
}
