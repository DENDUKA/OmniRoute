/**
 * Client-side decoding helpers for the stored request body snapshot.
 *
 * The diagnostics API stores the request body as `utf8` (valid UTF-8 text that
 * encodes back to the exact bytes) or `base64` (the exact captured byte prefix
 * for arbitrary binary data). Historical rows may have a `null` encoding and
 * the `legacy` capture marker. Decoding here is display-only: nothing is
 * logged, cached or written back.
 */

import type { RequestBodyCapture, RequestBodyEncoding } from "./types";

const HEX_PREVIEW_LIMIT_BYTES = 128;

export type DecodedRequestBody = {
  /** Encoding returned by the API (`null` for legacy rows without a marker). */
  storedEncoding: RequestBodyEncoding | null;
  /** Encoding used to read the string (`utf8` for legacy rows with a body). */
  effectiveEncoding: RequestBodyEncoding | null;
  capture: RequestBodyCapture | null;
  /** Exact recovered bytes, or `null` when they cannot be decoded. */
  bytes: Uint8Array | null;
  /** `true` when the stored value could be decoded (or there was no body). */
  bytesValid: boolean;
  /** Exact text preview (valid UTF-8 without NUL), or `null` for binary data. */
  textPreview: string | null;
  /** Bounded hex preview for binary data (empty when a text preview exists). */
  hexPreview: string;
  /** `true` when the bytes are not displayed as text. */
  binary: boolean;
};

function emptyResult(
  storedEncoding: RequestBodyEncoding | null,
  capture: RequestBodyCapture | null
): DecodedRequestBody {
  return {
    storedEncoding,
    effectiveEncoding: storedEncoding,
    capture,
    bytes: null,
    bytesValid: true,
    textPreview: null,
    hexPreview: "",
    binary: false,
  };
}

function toUint8Array(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function hasNulByte(bytes: Uint8Array): boolean {
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function hexPreview(bytes: Uint8Array): string {
  const shown = bytes.subarray(0, HEX_PREVIEW_LIMIT_BYTES);
  const parts: string[] = [];
  for (let index = 0; index < shown.length; index += 1) {
    parts.push(shown[index].toString(16).padStart(2, "0"));
  }
  const suffix = bytes.length > shown.length ? " …" : "";
  return `${parts.join(" ")}${suffix}`;
}

/** Decode a standard Base64 string to bytes without throwing. */
export function decodeBase64Bytes(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/\s+/g, "");
    if (normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
      return null;
    }
    const binary = atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Decode the stored request body into exact bytes plus a lossless display
 * preview. Base64 of invalid UTF-8/NUL bytes is shown as a hex preview; a
 * base64 payload that is valid UTF-8 without NUL bytes gets a text preview.
 */
export function decodeStoredRequestBody(
  body: string | null,
  encoding: string | null | undefined,
  capture?: string | null
): DecodedRequestBody {
  const storedEncoding: RequestBodyEncoding | null =
    encoding === "base64" ? "base64" : encoding === "utf8" ? "utf8" : null;
  const captureValue: RequestBodyCapture | null =
    capture === "exact" || capture === "reconstructed" || capture === "legacy" ? capture : null;

  if (body === null) {
    return emptyResult(storedEncoding, captureValue);
  }

  // Historical rows with a null encoding were stored as text; read them as
  // UTF-8 (their capture marker still flags the unknown fidelity).
  if (storedEncoding !== "base64") {
    return {
      storedEncoding,
      effectiveEncoding: "utf8",
      capture: captureValue,
      bytes: toUint8Array(body),
      bytesValid: true,
      textPreview: body,
      hexPreview: "",
      binary: false,
    };
  }

  const bytes = decodeBase64Bytes(body);
  if (!bytes) {
    return {
      storedEncoding,
      effectiveEncoding: "base64",
      capture: captureValue,
      bytes: null,
      bytesValid: false,
      textPreview: null,
      hexPreview: "",
      binary: false,
    };
  }

  const decodedText = hasNulByte(bytes) ? null : tryDecodeUtf8(bytes);
  if (decodedText !== null) {
    return {
      storedEncoding,
      effectiveEncoding: "base64",
      capture: captureValue,
      bytes,
      bytesValid: true,
      textPreview: decodedText,
      hexPreview: "",
      binary: false,
    };
  }

  return {
    storedEncoding,
    effectiveEncoding: "base64",
    capture: captureValue,
    bytes,
    bytesValid: true,
    textPreview: null,
    hexPreview: hexPreview(bytes),
    binary: true,
  };
}
