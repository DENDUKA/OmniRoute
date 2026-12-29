// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  decodeBase64Bytes,
  decodeStoredRequestBody,
} from "../../../src/shared/components/antigravityHttpDiagnostics/body";

function base64(bytes: number[]): string {
  return Buffer.from(bytes).toString("base64");
}

describe("request body decoding helpers", () => {
  it("restores exact bytes from Base64 without replacing invalid UTF-8 or NUL bytes", () => {
    const decoded = decodeStoredRequestBody(base64([255, 0, 128]), "base64", "exact");
    expect(decoded.storedEncoding).toBe("base64");
    expect(decoded.effectiveEncoding).toBe("base64");
    expect(decoded.capture).toBe("exact");
    expect(decoded.bytesValid).toBe(true);
    expect(decoded.bytes ? Array.from(decoded.bytes) : null).toEqual([255, 0, 128]);
    expect(decoded.textPreview).toBeNull();
    expect(decoded.binary).toBe(true);
    expect(decoded.hexPreview).toBe("ff 00 80");
  });

  it("shows a lossless text preview for Base64 that decodes to valid UTF-8 without NUL", () => {
    const text = '{"prompt":"Привет"}';
    const bytes = Array.from(new TextEncoder().encode(text));
    const decoded = decodeStoredRequestBody(base64(bytes), "base64", "exact");
    expect(decoded.bytesValid).toBe(true);
    expect(decoded.bytes ? Array.from(decoded.bytes) : null).toEqual(bytes);
    expect(decoded.textPreview).toBe(text);
    expect(decoded.binary).toBe(false);
    expect(decoded.hexPreview).toBe("");
  });

  it("keeps NUL-containing Base64 as binary instead of a text preview", () => {
    const decoded = decodeStoredRequestBody(base64([0, 1, 65]), "base64", "exact");
    expect(decoded.bytesValid).toBe(true);
    expect(decoded.bytes ? Array.from(decoded.bytes) : null).toEqual([0, 1, 65]);
    expect(decoded.textPreview).toBeNull();
    expect(decoded.binary).toBe(true);
    expect(decoded.hexPreview).toBe("00 01 41");
  });

  it("round-trips UTF-8 text through exact bytes", () => {
    const text = '{"prompt":"Привет"}';
    const decoded = decodeStoredRequestBody(text, "utf8", "exact");
    expect(decoded.storedEncoding).toBe("utf8");
    expect(decoded.effectiveEncoding).toBe("utf8");
    expect(decoded.bytesValid).toBe(true);
    expect(decoded.textPreview).toBe(text);
    const restored = new TextDecoder("utf-8", { fatal: true }).decode(decoded.bytes!);
    expect(restored).toBe(text);
    expect(decoded.binary).toBe(false);
  });

  it("reads a legacy row with a null encoding as UTF-8 while keeping the legacy capture marker", () => {
    const decoded = decodeStoredRequestBody('{"legacy":true}', null, "legacy");
    expect(decoded.storedEncoding).toBeNull();
    expect(decoded.effectiveEncoding).toBe("utf8");
    expect(decoded.capture).toBe("legacy");
    expect(decoded.bytes ? new TextDecoder().decode(decoded.bytes) : null).toBe('{"legacy":true}');
    expect(decoded.textPreview).toBe('{"legacy":true}');
  });

  it("reports invalid Base64 instead of throwing or guessing", () => {
    expect(decodeBase64Bytes("not base64!")).toBeNull();
    const decoded = decodeStoredRequestBody("not base64!", "base64", "exact");
    expect(decoded.bytesValid).toBe(false);
    expect(decoded.bytes).toBeNull();
    expect(decoded.textPreview).toBeNull();
    expect(decoded.hexPreview).toBe("");
  });

  it("bounds the binary hex preview", () => {
    const bytes = Array.from({ length: 200 }, (_, index) => index % 256);
    const decoded = decodeStoredRequestBody(base64(bytes), "base64", "exact");
    expect(decoded.binary).toBe(true);
    expect(decoded.bytes?.length).toBe(200);
    expect(decoded.hexPreview.endsWith(" …")).toBe(true);
    expect(decoded.hexPreview.split(" ").length).toBe(129);
  });

  it("returns an empty result when no body was stored", () => {
    const decoded = decodeStoredRequestBody(null, null, null);
    expect(decoded.bytes).toBeNull();
    expect(decoded.bytesValid).toBe(true);
    expect(decoded.textPreview).toBeNull();
    expect(decoded.effectiveEncoding).toBeNull();
  });
});
