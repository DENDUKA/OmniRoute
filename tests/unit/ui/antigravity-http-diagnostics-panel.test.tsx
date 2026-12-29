// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AntigravityHttpDiagnosticsPanel from "../../../src/shared/components/antigravityHttpDiagnostics/AntigravityHttpDiagnosticsPanel";
import type {
  DiagnosticsAttemptDetail,
  DiagnosticsAttemptSummary,
  DiagnosticsStatus,
} from "../../../src/shared/components/antigravityHttpDiagnostics/types";

const DEFAULT_LIMITS = {
  maxRecordBytes: 1_048_576,
  maxTotalBytes: 52_428_800,
  maxRecords: 2_000,
  retentionMs: 86_400_000,
  maxStreamFragments: 500,
};

const EMPTY_USAGE = {
  recordCount: 0,
  totalBytes: 0,
  inProgressCount: 0,
  oldestStartedAt: null,
  newestStartedAt: null,
  byState: {} as Record<string, number>,
  byOperation: {} as Record<string, number>,
};

const EMPTY_COUNTERS = {
  evictedRecords: 0,
  droppedWrites: 0,
  lastCleanupAt: null,
};

const DEFAULT_STORAGE_ENCRYPTION = {
  algorithm: "aes-256-gcm",
  keyAvailable: true,
  legacyPlaintextRecords: 0,
};

const REQUEST_BODY_STATUSES = [
  "pending",
  "captured",
  "truncated",
  "not_present",
  "unavailable",
  "incomplete",
  "skipped",
];
const REQUEST_BODY_REASONS = [
  "no_log",
  "max_record_bytes",
  "request_body_used",
  "unsupported_body_type",
  "body_read_failed",
  "body_serialization_failed",
  "legacy_not_recorded",
  "stream_error",
  "stream_cancelled",
  "stream_not_consumed",
  "transport_error",
];

const DEFAULT_OPERATIONS = [
  "generate",
  "image_generation",
  "oauth_refresh",
  "oauth_token_exchange",
  "oauth_import",
  "oauth_userinfo",
  "load_code_assist",
  "onboard_user",
  "fetch_available_models",
  "models_discovery",
  "retrieve_user_quota",
  "retrieve_user_quota_summary",
  "connection_test",
  "credits_check",
  "version_feed",
  "other",
];

function makeStatus(overrides: Partial<DiagnosticsStatus> = {}): DiagnosticsStatus {
  return {
    version: 1,
    enabled: false,
    active: false,
    enabledAt: null,
    expiresAt: null,
    connectionIds: null,
    limits: { ...DEFAULT_LIMITS, ...(overrides.limits ?? {}) },
    usage: { ...EMPTY_USAGE, ...(overrides.usage ?? {}) },
    counters: { ...EMPTY_COUNTERS, ...(overrides.counters ?? {}) },
    storageEncryption: { ...DEFAULT_STORAGE_ENCRYPTION, ...(overrides.storageEncryption ?? {}) },
    updatedAt: "2026-01-01T00:00:00.000Z",
    supported: {
      operations: DEFAULT_OPERATIONS,
      recordStates: ["in_progress", "complete", "truncated", "skipped", "incomplete"],
      outcomes: [
        "in_progress",
        "success",
        "http_error",
        "transport_error",
        "timeout",
        "cancelled",
        "incomplete",
      ],
      observationPoints: ["application_before_transport", "transport_bridge_request"],
      transports: ["node_fetch", "antigravity_go_tls", "injected_fetch"],
      requestBodyStatuses: REQUEST_BODY_STATUSES,
      requestBodyReasons: REQUEST_BODY_REASONS,
      requestBodyEncodings: ["utf8", "base64"],
      requestBodyCaptures: ["exact", "reconstructed", "legacy"],
      ...(overrides.supported ?? {}),
    },
    ...overrides,
  };
}

function makeSummary(
  overrides: Partial<DiagnosticsAttemptSummary> = {}
): DiagnosticsAttemptSummary {
  const id = overrides.id ?? "record-1";
  return {
    id,
    attemptId: `attempt-${id}`,
    logicalId: `logical-${id}`,
    attemptNumber: 1,
    operation: "generate",
    provider: "antigravity",
    connectionId: "conn-1",
    model: "gemini-2.5-pro",
    background: false,
    retryReason: null,
    startedAt: "2026-01-01T10:00:00.000Z",
    endedAt: "2026-01-01T10:00:00.250Z",
    durationMs: 250,
    method: "POST",
    url: "https://example.invalid/v1internal:generateContent",
    status: 200,
    outcome: "success",
    state: "complete",
    streaming: false,
    observationPoint: "application_before_transport",
    transport: "node_fetch",
    noLog: false,
    requestBytes: 120,
    responseBytes: 240,
    requestTruncated: false,
    requestBodyStatus: "captured",
    requestBodyReason: null,
    requestBodyEncoding: "utf8",
    requestBodyCapture: "exact",
    responseTruncated: false,
    hasRequestHeaders: true,
    hasRequestBody: true,
    hasResponseHeaders: true,
    hasResponseBody: true,
    hasResponseFragments: false,
    responseFragmentCount: 0,
    error: null,
    ...overrides,
  };
}

function makeDetail(
  summaryOverrides: Partial<DiagnosticsAttemptSummary> = {},
  detailOverrides: Partial<DiagnosticsAttemptDetail> = {}
): DiagnosticsAttemptDetail {
  const summary = makeSummary(summaryOverrides);
  return {
    ...summary,
    requestHeaders: { authorization: "Bearer __FAKE_ACCESS_TOKEN__" },
    requestBody: JSON.stringify({ prompt: "__FAKE_PROMPT__" }),
    responseHeaders: { "content-type": "application/json" },
    responseBody: JSON.stringify({ text: "__FAKE_ANSWER__" }),
    responseFragments: null,
    createdAt: summary.startedAt,
    updatedAt: summary.endedAt ?? summary.startedAt,
    ...detailOverrides,
  };
}

function jsonResponse(
  payload: unknown,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response {
  return new Response(JSON.stringify(payload), {
    status: init.status ?? 200,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function mockFetch(handler: FetchHandler) {
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function fetchCalls(fn: ReturnType<typeof mockFetch>) {
  return fn.mock.calls.map(([input, init]) => ({
    url: String(input),
    init: (init ?? {}) as RequestInit,
  }));
}

function apiPath(url: string): { pathname: string; params: URLSearchParams } {
  const parsed = new URL(url, "http://localhost");
  return { pathname: parsed.pathname, params: parsed.searchParams };
}

function mockRecordFetch(
  summary: DiagnosticsAttemptSummary,
  detail: DiagnosticsAttemptDetail,
  status: DiagnosticsStatus = makeStatus({ enabled: true, active: true })
) {
  return mockFetch((url) => {
    const { pathname } = apiPath(url);
    if (pathname === "/api/diagnostics/antigravity-http/status") {
      return jsonResponse({ data: status });
    }
    if (pathname === "/api/diagnostics/antigravity-http/records") {
      return jsonResponse({
        data: [summary],
        meta: { total: 1, limit: 50, offset: 0, order: "desc" },
      });
    }
    if (pathname === `/api/diagnostics/antigravity-http/records/${summary.id}`) {
      return jsonResponse({ data: detail });
    }
    return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
  });
}

function stubDownloadUrls() {
  const state: { blob: Blob | null } = { blob: null };
  const createObjectURL = vi.fn((blob: Blob) => {
    state.blob = blob;
    return "blob:request-body";
  });
  const revokeObjectURL = vi.fn();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: createObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  });
  return {
    createObjectURL,
    revokeObjectURL,
    getBlob: () => state.blob,
    restore: () => {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: originalCreate,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: originalRevoke,
      });
    },
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Antigravity HTTP diagnostics panel", () => {
  it("shows a loading state, then hides stored content while diagnostic mode is disabled", async () => {
    let resolveStatus: ((res: Response) => void) | null = null;
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return new Promise<Response>((resolve) => {
          resolveStatus = resolve;
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(screen.getByText("Loading diagnostics status…")).toBeTruthy();

    await act(async () => {
      resolveStatus?.(
        jsonResponse({
          data: makeStatus({
            usage: {
              ...EMPTY_USAGE,
              recordCount: 5,
              totalBytes: 4096,
              oldestStartedAt: "2026-01-01T09:00:00.000Z",
              newestStartedAt: "2026-01-01T10:00:00.000Z",
            },
          }),
        })
      );
    });

    expect(await screen.findByText("Disabled")).toBeTruthy();
    expect(screen.getByText(/5 records are still stored/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enable diagnostics" })).toBeTruthy();
    expect(fetchCalls(fetchMock).some((call) => call.url.includes("/records"))).toBe(false);
    expect(screen.queryByText("__FAKE_ACCESS_TOKEN__")).toBeNull();
  });

  it("groups physical attempts by logical request, separates background operations and shows record flags", async () => {
    const status = makeStatus({
      enabled: true,
      active: true,
      enabledAt: "2026-01-01T09:00:00.000Z",
      expiresAt: "2026-01-01T11:00:00.000Z",
      usage: {
        recordCount: 4,
        totalBytes: 5_000,
        inProgressCount: 0,
        oldestStartedAt: "2026-01-01T09:01:00.000Z",
        newestStartedAt: "2026-01-01T09:10:00.000Z",
        byState: { complete: 2, truncated: 1, skipped: 1 },
        byOperation: { generate: 2, oauth_refresh: 1, load_code_assist: 1 },
      },
      counters: { evictedRecords: 1, droppedWrites: 2, lastCleanupAt: null },
    });
    const records = [
      makeSummary({
        id: "record-1",
        logicalId: "logical-a",
        attemptNumber: 1,
        status: 200,
        state: "complete",
        outcome: "success",
        requestTruncated: true,
        responseFragmentCount: 2,
      }),
      makeSummary({
        id: "record-2",
        logicalId: "logical-a",
        attemptNumber: 2,
        retryReason: "same_url_retry",
        status: 429,
        state: "truncated",
        outcome: "http_error",
        responseTruncated: true,
        observationPoint: "transport_bridge_request",
        transport: "antigravity_go_tls",
      }),
      makeSummary({
        id: "record-3",
        logicalId: "logical-background",
        operation: "oauth_refresh",
        connectionId: "conn-2",
        model: null,
        background: true,
        status: 200,
        state: "complete",
        outcome: "success",
      }),
      makeSummary({
        id: "record-4",
        logicalId: "logical-nolog",
        operation: "load_code_assist",
        background: true,
        noLog: true,
        state: "skipped",
        outcome: "success",
        status: 200,
        url: null,
        requestBodyEncoding: null,
        requestBodyCapture: null,
        hasRequestHeaders: false,
        hasRequestBody: false,
        hasResponseHeaders: false,
        hasResponseBody: false,
        hasResponseFragments: false,
      }),
    ];
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: records,
          meta: { total: 4, limit: 50, offset: 0, order: "desc" },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Unmasked diagnostic data")).toBeTruthy();
    expect(await screen.findByText("2 attempts could not be saved")).toBeTruthy();
    expect(await screen.findByText("1 old records were evicted")).toBeTruthy();
    expect(screen.getAllByText("Application before transport").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Antigravity Go TLS")).toBeTruthy();
    expect(screen.getAllByText("Skipped (noLog)").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Truncated").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Request truncated").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Response truncated").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("2 fragments")).toBeTruthy();

    const logicalASection = screen.getByRole("region", { name: "Logical request logical-a" });
    const attemptsInGroup = within(logicalASection).getAllByText(/^Attempt #\d+$/);
    expect(attemptsInGroup.map((node) => node.textContent)).toEqual(["Attempt #1", "Attempt #2"]);
    expect(within(logicalASection).getByText("Client request")).toBeTruthy();
    expect(within(logicalASection).getByText("2 physical attempts")).toBeTruthy();
    expect(within(logicalASection).getByText(/same_url_retry/)).toBeTruthy();

    const backgroundSection = screen.getByRole("region", {
      name: "Logical request logical-background",
    });
    expect(
      within(backgroundSection).getByText("Background operation (no client request)")
    ).toBeTruthy();

    const recordsCall = fetchCalls(fetchMock).find((call) => call.url.includes("/records?"));
    expect(recordsCall).toBeTruthy();
    const { params } = apiPath(recordsCall!.url);
    expect(params.get("order")).toBe("desc");
    expect(params.get("limit")).toBe("50");
    expect(params.get("offset")).toBe("0");
    expect(recordsCall!.init.cache).toBe("no-store");
    expect(recordsCall!.init.credentials).toBe("same-origin");
  });

  it("applies operation, connection, status, time and background filters and resets them", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [],
          meta: { total: 0, limit: 50, offset: 0, order: "desc" },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(await screen.findByText("No captured attempts")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Operation"), { target: { value: "generate" } });
    fireEvent.change(screen.getByLabelText("Connection ID"), {
      target: { value: " conn-1, conn-2 " },
    });
    fireEvent.change(screen.getByLabelText("HTTP status"), { target: { value: "429" } });
    fireEvent.change(screen.getByLabelText("Record state"), { target: { value: "truncated" } });
    fireEvent.change(screen.getByLabelText("Outcome"), { target: { value: "http_error" } });
    fireEvent.change(screen.getByLabelText("Request origin"), { target: { value: "true" } });
    fireEvent.change(screen.getByLabelText("noLog content"), { target: { value: "false" } });
    fireEvent.change(screen.getByLabelText("Logical request ID"), {
      target: { value: "logical-abc" },
    });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gemini-2.5-pro" } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-01T10:00" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-01-01T11:00" } });
    fireEvent.change(screen.getByLabelText("Order"), { target: { value: "asc" } });
    fireEvent.change(screen.getByLabelText("Rows per page"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));

    await waitFor(() => {
      const recordsCalls = fetchCalls(fetchMock).filter((call) => call.url.includes("/records?"));
      expect(recordsCalls.length).toBeGreaterThanOrEqual(2);
    });
    const filtered = fetchCalls(fetchMock)
      .filter((call) => call.url.includes("/records?"))
      .at(-1)!;
    const params = apiPath(filtered.url).params;
    expect(params.get("operation")).toBe("generate");
    expect(params.get("connectionId")).toBe("conn-1, conn-2");
    expect(params.get("status")).toBe("429");
    expect(params.get("state")).toBe("truncated");
    expect(params.get("outcome")).toBe("http_error");
    expect(params.get("background")).toBe("true");
    expect(params.get("noLog")).toBe("false");
    expect(params.get("logicalId")).toBe("logical-abc");
    expect(params.get("model")).toBe("gemini-2.5-pro");
    expect(params.get("from")).toBe(new Date("2026-01-01T10:00").toISOString());
    expect(params.get("to")).toBe(new Date("2026-01-01T11:00").toISOString());
    expect(params.get("order")).toBe("asc");
    expect(params.get("limit")).toBe("25");
    expect(params.get("offset")).toBe("0");
    expect(await screen.findByText("No attempts match these filters")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => {
      const latest = fetchCalls(fetchMock)
        .filter((call) => call.url.includes("/records?"))
        .at(-1);
      expect(latest).toBeTruthy();
      const resetParams = apiPath(latest!.url).params;
      expect(resetParams.get("operation")).toBeNull();
      expect(resetParams.get("connectionId")).toBeNull();
      expect(resetParams.get("status")).toBeNull();
      expect(resetParams.get("limit")).toBe("50");
      expect(resetParams.get("order")).toBe("desc");
    });
  });

  it("validates the status filter before querying the API", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [],
          meta: { total: 0, limit: 50, offset: 0, order: "desc" },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(await screen.findByText("No captured attempts")).toBeTruthy();
    const recordsCallsBefore = fetchCalls(fetchMock).filter((call) =>
      call.url.includes("/records?")
    ).length;

    fireEvent.change(screen.getByLabelText("HTTP status"), { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));

    expect(
      await screen.findByText("HTTP status must be a whole number between 100 and 599.")
    ).toBeTruthy();
    expect(fetchCalls(fetchMock).filter((call) => call.url.includes("/records?")).length).toBe(
      recordsCallsBefore
    );
  });

  it("shows unmasked headers, bodies and SSE fragments with truncation and observation details", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({
      id: "record-detail",
      streaming: true,
      state: "truncated",
      outcome: "success",
      requestTruncated: true,
      responseTruncated: true,
      hasResponseFragments: true,
      responseFragmentCount: 1,
    });
    const detail = makeDetail(
      {
        id: "record-detail",
        streaming: true,
        state: "truncated",
        outcome: "success",
        requestTruncated: true,
        responseTruncated: true,
        hasResponseFragments: true,
        responseFragmentCount: 1,
        url: "https://example.invalid/v1internal:streamGenerateContent?alt=sse",
      },
      {
        requestHeaders: {
          authorization: "Bearer __FAKE_ACCESS_TOKEN__",
          "x-omniroute-fake-cookie": "__FAKE_COOKIE__",
        },
        requestBody: JSON.stringify({ prompt: "__FAKE_PROMPT__" }),
        responseHeaders: { "set-cookie": "session=__FAKE_RESPONSE_COOKIE__" },
        responseBody: null,
        responseFragments: [
          {
            seq: 1,
            atMs: 12,
            bytes: 34,
            data: 'data: {"text":"__FAKE_SSE__"}\n\n',
          },
        ],
      }
    );
    let resolveDetail: ((res: Response) => void) | null = null;
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-detail") {
        return new Promise<Response>((resolve) => {
          resolveDetail = resolve;
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    const inspect = await screen.findByRole("button", { name: "Inspect record record-detail" });
    fireEvent.click(inspect);
    expect(await screen.findByText("Loading attempt details…")).toBeTruthy();

    await act(async () => {
      resolveDetail?.(jsonResponse({ data: detail }));
    });

    expect(await screen.findByText("Bearer __FAKE_ACCESS_TOKEN__")).toBeTruthy();
    expect(screen.getByText("__FAKE_COOKIE__")).toBeTruthy();
    expect(screen.getByText("session=__FAKE_RESPONSE_COOKIE__")).toBeTruthy();
    expect(screen.getByText(/__FAKE_PROMPT__/)).toBeTruthy();
    expect(screen.getByText(/__FAKE_SSE__/)).toBeTruthy();
    expect(screen.getByText("Stored content was truncated")).toBeTruthy();
    expect(screen.getByText("Fragment #1 · at 12 ms · 34 bytes")).toBeTruthy();
    expect(screen.getByText("Observation point and transport")).toBeTruthy();
    expect(
      screen.getByText(
        "Recorded after OmniRoute prepared the request and before handing it to the HTTP transport. The transport may still add or rewrite headers."
      )
    ).toBeTruthy();
    expect(
      screen.getByText(
        "Unmasked values: this record was captured while diagnostic mode was explicitly enabled."
      )
    ).toBeTruthy();

    const detailCall = fetchCalls(fetchMock).find((call) =>
      call.url.includes("/records/record-detail")
    );
    expect(detailCall).toBeTruthy();
    expect(detailCall!.init.cache).toBe("no-store");
    expect(detailCall!.init.credentials).toBe("same-origin");
    expect(initMethodOf(detailCall!.init)).toBe("GET");
  });

  it("shows skipped noLog metadata without headers or bodies", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({
      id: "record-skipped",
      noLog: true,
      state: "skipped",
      background: true,
      url: null,
      requestBodyEncoding: null,
      requestBodyCapture: null,
      hasRequestHeaders: false,
      hasRequestBody: false,
      hasResponseHeaders: false,
      hasResponseBody: false,
      hasResponseFragments: false,
    });
    const detail = makeDetail(
      {
        id: "record-skipped",
        noLog: true,
        state: "skipped",
        background: true,
        url: null,
        hasRequestHeaders: false,
        hasRequestBody: false,
        hasResponseHeaders: false,
        hasResponseBody: false,
        hasResponseFragments: false,
      },
      {
        requestHeaders: null,
        requestBody: null,
        responseHeaders: null,
        responseBody: null,
        responseFragments: null,
      }
    );
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-skipped") {
        return jsonResponse({ data: detail });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect record record-skipped" }));

    expect(await screen.findByText("Content skipped because of noLog")).toBeTruthy();
    expect(screen.queryByText("Request headers")).toBeNull();
    expect(screen.queryByText("Response body")).toBeNull();
    expect(screen.queryByText("__FAKE_ACCESS_TOKEN__")).toBeNull();
    expect(screen.queryByText("Base64")).toBeNull();
    expect(screen.queryByText("UTF-8")).toBeNull();
    expect(screen.queryByText("Exact")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download exact bytes" })).toBeNull();
  });

  it("shows management access denied on 403 and does not request records", async () => {
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse(
          { error: { message: "Forbidden" }, requestId: "req-1" },
          { status: 403 }
        );
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Management access required")).toBeTruthy();
    expect(
      screen.getByText(
        "You do not have permission to view or manage this diagnostics journal. Sign in with a management account or use a management-scoped API key."
      )
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Enable diagnostics" })).toBeNull();
    expect(fetchCalls(fetchMock).some((call) => call.url.includes("/records"))).toBe(false);
  });

  it("shows a status API error and recovers through Retry", async () => {
    let attempts = 0;
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        attempts += 1;
        if (attempts === 1) {
          return jsonResponse(
            { error: { message: "Diagnostics storage unavailable" } },
            { status: 503 }
          );
        }
        return jsonResponse({ data: makeStatus() });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Could not load diagnostics status")).toBeTruthy();
    expect(screen.getByText("Diagnostics storage unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Disabled")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Enable diagnostics" })).toBeTruthy();
  });

  it("shows a records API error and recovers through Retry", async () => {
    let recordsAttempts = 0;
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: makeStatus({ enabled: true, active: true }) });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        recordsAttempts += 1;
        if (recordsAttempts === 1) {
          return jsonResponse(
            { error: { message: "Records temporarily unavailable" } },
            { status: 503 }
          );
        }
        return jsonResponse({
          data: [],
          meta: { total: 0, limit: 50, offset: 0, order: "desc" },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Could not load captured attempts")).toBeTruthy();
    expect(screen.getByText("Records temporarily unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No captured attempts")).toBeTruthy();
    expect(recordsAttempts).toBe(2);
  });

  it("shows a missing detail record error and recovers through Retry", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({ id: "record-missing" });
    const detail = makeDetail({ id: "record-missing" });
    let detailAttempts = 0;
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-missing") {
        detailAttempts += 1;
        if (detailAttempts === 1) {
          return jsonResponse(
            { error: { message: "Record not found" }, requestId: "req-2" },
            { status: 404 }
          );
        }
        return jsonResponse({ data: detail });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect record record-missing" }));

    expect(
      await screen.findByText(
        "This record no longer exists. It may have been evicted by storage limits or removed by cleanup."
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Bearer __FAKE_ACCESS_TOKEN__")).toBeTruthy();
  });

  it("enables, updates lifetime and disables diagnostics", async () => {
    let current = makeStatus();
    const fetchMock = mockFetch((url, init) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: current });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [],
          meta: { total: 0, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/enable" && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { durationMinutes?: number };
        current = makeStatus({
          ...current,
          enabled: true,
          active: true,
          enabledAt: "2026-01-01T00:00:00.000Z",
          expiresAt: new Date(
            Date.parse("2026-01-01T00:00:00.000Z") + (body.durationMinutes ?? 60) * 60_000
          ).toISOString(),
          updatedAt: "2026-01-01T00:01:00.000Z",
        });
        return jsonResponse({ success: true, data: current });
      }
      if (pathname === "/api/diagnostics/antigravity-http/config" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body ?? "{}")) as { durationMinutes?: number };
        current = makeStatus({
          ...current,
          expiresAt: new Date(
            Date.parse("2026-01-01T00:02:00.000Z") + (body.durationMinutes ?? 60) * 60_000
          ).toISOString(),
          updatedAt: "2026-01-01T00:02:00.000Z",
        });
        return jsonResponse({ success: true, data: current });
      }
      if (pathname === "/api/diagnostics/antigravity-http/disable" && init?.method === "POST") {
        current = makeStatus({
          ...current,
          enabled: false,
          active: false,
          expiresAt: null,
          updatedAt: "2026-01-01T00:03:00.000Z",
        });
        return jsonResponse({ success: true, data: current });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(await screen.findByText("Disabled")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Lifetime (minutes)"), { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: "Enable diagnostics" }));

    expect(await screen.findByText("Recording active")).toBeTruthy();
    expect(screen.getByText("Diagnostic mode enabled.")).toBeTruthy();
    expect(screen.queryByText(/Stored content is hidden/)).toBeNull();

    const enableCall = fetchCalls(fetchMock).find((call) => call.url.endsWith("/enable"));
    expect(enableCall).toBeTruthy();
    expect(enableCall!.init.method).toBe("POST");
    expect(enableCall!.init.cache).toBe("no-store");
    expect(enableCall!.init.credentials).toBe("same-origin");
    expect(JSON.parse(String(enableCall!.init.body))).toEqual({ durationMinutes: 120 });
    await waitFor(() =>
      expect(fetchCalls(fetchMock).some((call) => call.url.includes("/records?"))).toBe(true)
    );

    fireEvent.change(screen.getByLabelText("Lifetime (minutes)"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Update lifetime" }));
    expect(await screen.findByText("Diagnostic mode lifetime updated.")).toBeTruthy();
    const lifetimeCall = fetchCalls(fetchMock).find(
      (call) => call.url.endsWith("/config") && call.init.method === "PUT"
    );
    expect(lifetimeCall).toBeTruthy();
    expect(JSON.parse(String(lifetimeCall!.init.body))).toEqual({ durationMinutes: 30 });

    fireEvent.click(screen.getByRole("button", { name: "Disable diagnostics" }));
    expect(await screen.findByText("Diagnostic mode disabled.")).toBeTruthy();
    expect(await screen.findByText("Disabled")).toBeTruthy();
    expect(screen.getByText(/Stored content is hidden while diagnostic mode is off/)).toBeTruthy();
    const disableCall = fetchCalls(fetchMock).find((call) => call.url.endsWith("/disable"));
    expect(disableCall?.init.method).toBe("POST");
  });

  it("validates and saves storage settings", async () => {
    let current = makeStatus();
    const fetchMock = mockFetch((url, init) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: current });
      }
      if (pathname === "/api/diagnostics/antigravity-http/config" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        current = makeStatus({
          connectionIds: (body.connectionIds as string[] | null) ?? null,
          limits: {
            ...current.limits,
            retentionMs: Number(body.retentionMs),
            maxRecordBytes: Number(body.maxRecordBytes),
            maxTotalBytes: Number(body.maxTotalBytes),
            maxRecords: Number(body.maxRecords),
            maxStreamFragments: Number(body.maxStreamFragments),
          },
          updatedAt: "2026-01-01T00:05:00.000Z",
        });
        return jsonResponse({ success: true, data: current });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(await screen.findByText("Disabled")).toBeTruthy();
    expect((screen.getByLabelText("Retention (minutes)") as HTMLInputElement).value).toBe("1440");

    fireEvent.change(screen.getByLabelText("Retention (minutes)"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(
      await screen.findByText(
        "Check the settings values: retention must be between 1 and 43200 minutes"
      )
    ).toBeTruthy();
    expect(fetchCalls(fetchMock).some((call) => call.url.endsWith("/config"))).toBe(false);

    fireEvent.change(screen.getByLabelText("Retention (minutes)"), { target: { value: "60" } });
    fireEvent.change(screen.getByLabelText("Connection IDs"), {
      target: { value: " conn-1, conn-2 " },
    });
    fireEvent.change(screen.getByLabelText("Max records"), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    expect(await screen.findByText("Settings saved.")).toBeTruthy();
    const configCall = fetchCalls(fetchMock).find((call) => call.url.endsWith("/config"));
    expect(configCall).toBeTruthy();
    expect(configCall!.init.method).toBe("PUT");
    expect(JSON.parse(String(configCall!.init.body))).toEqual({
      connectionIds: ["conn-1", "conn-2"],
      retentionMs: 3_600_000,
      maxRecordBytes: 1_048_576,
      maxTotalBytes: 52_428_800,
      maxRecords: 100,
      maxStreamFragments: 500,
    });
    await waitFor(() =>
      expect((screen.getByLabelText("Retention (minutes)") as HTMLInputElement).value).toBe("60")
    );
  });

  it("runs cleanup and clears all records only after confirmation", async () => {
    let current = makeStatus({
      enabled: true,
      active: true,
      usage: { ...EMPTY_USAGE, recordCount: 3, totalBytes: 300 },
    });
    const fetchMock = mockFetch((url, init) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: current });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records" && init?.method === "DELETE") {
        current = makeStatus({
          ...current,
          usage: { ...EMPTY_USAGE, recordCount: 0, totalBytes: 0 },
          updatedAt: "2026-01-01T00:07:00.000Z",
        });
        return jsonResponse({ success: true, data: { deleted: 2, status: current } });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [],
          meta: { total: 0, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/cleanup" && init?.method === "POST") {
        current = makeStatus({
          ...current,
          usage: { ...current.usage, recordCount: 2, totalBytes: 200 },
          counters: { ...current.counters, lastCleanupAt: "2026-01-01T00:06:00.000Z" },
          updatedAt: "2026-01-01T00:06:00.000Z",
        });
        return jsonResponse({
          success: true,
          data: {
            deleted: 1,
            markedIncomplete: 0,
            disabledExpired: false,
            errors: 0,
            status: current,
          },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(await screen.findByText("Recording active")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Run cleanup" }));
    expect(
      await screen.findByText("Cleanup completed: deleted 1, marked incomplete 0.")
    ).toBeTruthy();
    expect(fetchCalls(fetchMock).some((call) => call.url.endsWith("/cleanup"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clear all records" }));
    expect(
      await screen.findByRole("button", { name: "Confirm: delete 2 stored records" })
    ).toBeTruthy();
    expect(fetchCalls(fetchMock).some((call) => call.init.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Confirm: delete 2 stored records" }));
    expect(await screen.findByText("Deleted 2 records.")).toBeTruthy();
    const deleteCall = fetchCalls(fetchMock).find((call) => call.init.method === "DELETE");
    expect(deleteCall).toBeTruthy();
    expect(deleteCall!.url).toContain("/api/diagnostics/antigravity-http/records");
    expect(await screen.findByText("No captured attempts")).toBeTruthy();
  });

  it("exports selected records through the JSON attachment endpoint", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const records = [
      makeSummary({ id: "record-export-1" }),
      makeSummary({ id: "record-export-2" }),
    ];
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: records,
          meta: { total: 2, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/export") {
        return jsonResponse(
          { formatVersion: 1, exportedAt: "2026-01-01T00:00:00.000Z", count: 1, records: [] },
          { headers: { "Content-Disposition": 'attachment; filename="diagnostics-test.json"' } }
        );
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    const createObjectURL = vi.fn(() => "blob:diagnostics");
    const revokeObjectURL = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    try {
      render(<AntigravityHttpDiagnosticsPanel />);
      expect(
        await screen.findByRole("button", { name: "Inspect record record-export-1" })
      ).toBeTruthy();
      const exportButton = screen.getByRole("button", {
        name: "Export selected",
      }) as HTMLButtonElement;
      expect(exportButton.disabled).toBe(true);

      fireEvent.click(screen.getByLabelText("Select record record-export-1"));
      await waitFor(() => expect(exportButton.disabled).toBe(false));
      fireEvent.click(exportButton);

      expect(await screen.findByText("Exported 1 records.")).toBeTruthy();
      const exportCall = fetchCalls(fetchMock).find((call) => call.url.includes("/export?"));
      expect(exportCall).toBeTruthy();
      expect(apiPath(exportCall!.url).params.get("ids")).toBe("record-export-1");
      expect(exportCall!.init.cache).toBe("no-store");
      expect(exportCall!.init.credentials).toBe("same-origin");
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:diagnostics");
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: originalCreate,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: originalRevoke,
      });
    }
  });

  it("shows state=incomplete and the explicit request body reason in the list and details", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-incomplete",
      state: "incomplete",
      outcome: "success",
      status: 200,
      requestTruncated: false,
      requestBodyStatus: "unavailable",
      requestBodyReason: "body_read_failed",
      requestBodyEncoding: null,
      requestBodyCapture: null,
      requestBytes: null,
      hasRequestBody: false,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, {
      requestBody: null,
      responseBody: JSON.stringify({ text: "__FAKE_ANSWER__" }),
    });
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-incomplete") {
        return jsonResponse({ data: detail });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(
      await screen.findByText("Request body not recorded: request body could not be read")
    ).toBeTruthy();
    expect(screen.getByText("Incomplete")).toBeTruthy();
    expect(screen.queryByText("Complete")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Inspect record record-incomplete" }));

    expect(await screen.findByText("This record is incomplete")).toBeTruthy();
    expect(
      screen.getByText(
        "This record is incomplete: the request body was not recorded (request body could not be read). requestTruncated=false does not mean the body was stored."
      )
    ).toBeTruthy();
    expect(screen.getAllByText("Request body status").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Request body reason").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Not recorded").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("request body could not be read").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByText("The request body was not stored: request body could not be read.")
    ).toBeTruthy();
    expect(screen.getByText(/__FAKE_ANSWER__/)).toBeTruthy();
    expect(screen.queryByText("Complete")).toBeNull();
  });

  it("shows explicit reasons for truncated, legacy and skipped request bodies and missing response bodies", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const records = [
      makeSummary({
        id: "record-truncated-body",
        state: "truncated",
        outcome: "success",
        requestTruncated: true,
        requestBodyStatus: "truncated",
        requestBodyReason: "max_record_bytes",
      }),
      makeSummary({
        id: "record-legacy-body",
        state: "incomplete",
        outcome: "success",
        requestTruncated: false,
        requestBodyStatus: "unavailable",
        requestBodyReason: "legacy_not_recorded",
        requestBodyEncoding: null,
        requestBodyCapture: null,
        hasRequestBody: false,
        hasResponseBody: false,
        hasResponseFragments: false,
      }),
      makeSummary({
        id: "record-nolog-body",
        operation: "oauth_refresh",
        background: true,
        noLog: true,
        state: "skipped",
        outcome: "success",
        requestTruncated: false,
        requestBodyStatus: "skipped",
        requestBodyReason: "no_log",
        requestBodyEncoding: null,
        requestBodyCapture: null,
        hasRequestBody: false,
        hasResponseBody: false,
        hasResponseFragments: false,
      }),
    ];
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: records,
          meta: { total: 3, limit: 50, offset: 0, order: "desc" },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(
      await screen.findByText("Request body not recorded: not recorded by an earlier version")
    ).toBeTruthy();
    expect(screen.getByText("Request body skipped: noLog request")).toBeTruthy();
    expect(screen.getAllByText("Reason: record size limit reached").length).toBeGreaterThanOrEqual(
      1
    );
    expect(screen.getByText("Response body not stored")).toBeTruthy();
    expect(screen.getAllByText("Truncated").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Incomplete").length).toBeGreaterThanOrEqual(1);
  });

  it("keeps unmasked headers, bodies and SSE visible with storage encryption on and never logs or caches values", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({
      id: "record-raw",
      streaming: true,
      state: "complete",
      outcome: "success",
      requestBodyStatus: "captured",
      hasResponseFragments: true,
      responseFragmentCount: 1,
    });
    const detail = makeDetail(
      {
        id: "record-raw",
        streaming: true,
        state: "complete",
        outcome: "success",
        requestBodyStatus: "captured",
        hasResponseFragments: true,
        responseFragmentCount: 1,
      },
      {
        requestHeaders: {
          authorization: "Bearer __FAKE_ACCESS_TOKEN__",
          cookie: "session=__FAKE_COOKIE__",
        },
        requestBody: JSON.stringify({ prompt: "__FAKE_PROMPT__" }),
        responseHeaders: { "content-type": "text/event-stream" },
        responseBody: null,
        responseFragments: [
          { seq: 1, atMs: 5, bytes: 30, data: 'data: {"text":"__FAKE_SSE__"}\n\n' },
        ],
      }
    );
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-raw") {
        return jsonResponse({ data: detail });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });
    const consoleSpies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];
    const storageSpy = vi.spyOn(Storage.prototype, "setItem");

    render(<AntigravityHttpDiagnosticsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect record record-raw" }));

    expect(await screen.findByText("Bearer __FAKE_ACCESS_TOKEN__")).toBeTruthy();
    expect(screen.getByText("session=__FAKE_COOKIE__")).toBeTruthy();
    expect(screen.getByText(/__FAKE_PROMPT__/)).toBeTruthy();
    expect(screen.getByText(/__FAKE_SSE__/)).toBeTruthy();
    expect(screen.getAllByText("Captured").length).toBeGreaterThanOrEqual(1);

    const serializedCalls = consoleSpies
      .flatMap((spy) => spy.mock.calls.flat())
      .map((value) => {
        if (typeof value === "string") return value;
        try {
          return JSON.stringify(value);
        } catch {
          return String(value);
        }
      })
      .join(" ");
    expect(serializedCalls).not.toMatch(/__FAKE_|Bearer /);
    expect(storageSpy).not.toHaveBeenCalled();
  });

  it("disables enabling when the storage encryption key is unavailable", async () => {
    const status = makeStatus({
      storageEncryption: {
        algorithm: "aes-256-gcm",
        keyAvailable: false,
        legacyPlaintextRecords: 0,
      },
    });
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Storage encryption key is not configured")).toBeTruthy();
    expect(screen.getByText("Missing")).toBeTruthy();
    expect(screen.getByText("Enabling diagnostics requires STORAGE_ENCRYPTION_KEY.")).toBeTruthy();
    const enableButton = screen.getByRole("button", {
      name: "Enable diagnostics",
    }) as HTMLButtonElement;
    expect(enableButton.disabled).toBe(true);
    expect(fetchCalls(fetchMock).some((call) => call.url.includes("/records"))).toBe(false);
  });

  it("hides stored records and does not request them while the encryption key is unavailable", async () => {
    const status = makeStatus({
      enabled: true,
      active: true,
      usage: { ...EMPTY_USAGE, recordCount: 2, totalBytes: 300 },
      storageEncryption: {
        algorithm: "aes-256-gcm",
        keyAvailable: false,
        legacyPlaintextRecords: 0,
      },
    });
    const fetchMock = mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(
      await screen.findByText("Stored records cannot be read without the encryption key")
    ).toBeTruthy();
    expect(screen.getByText("Stopped: encryption key missing")).toBeTruthy();
    expect(screen.queryByText("Recording active")).toBeNull();
    expect(
      screen.getByText(
        "STORAGE_ENCRYPTION_KEY is not configured, so diagnostic content cannot be decrypted. Recording is stopped and stored records are hidden. Configure the key to read or export them."
      )
    ).toBeTruthy();
    expect(fetchCalls(fetchMock).some((call) => call.url.includes("/records"))).toBe(false);
    expect(screen.queryByRole("button", { name: /Inspect record/ })).toBeNull();
    expect(screen.queryByText("Request headers")).toBeNull();
  });

  it("explains a 409 storage_encryption_key_missing response when enabling", async () => {
    const status = makeStatus();
    mockFetch((url, init) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/enable" && init?.method === "POST") {
        return jsonResponse(
          {
            error: {
              message:
                "Antigravity HTTP diagnostics require STORAGE_ENCRYPTION_KEY; plaintext diagnostic storage is not allowed.",
              type: "conflict",
              details: { code: "storage_encryption_key_missing" },
            },
            requestId: "req-409",
          },
          { status: 409 }
        );
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    await screen.findByText("Disabled");
    fireEvent.click(screen.getByRole("button", { name: "Enable diagnostics" }));

    expect(
      await screen.findByText(
        "Antigravity diagnostics requires STORAGE_ENCRYPTION_KEY: content cannot be stored or decrypted without it."
      )
    ).toBeTruthy();
    expect(screen.getByText("Action failed")).toBeTruthy();
    expect(screen.getByText("Disabled")).toBeTruthy();
  });

  it("explains a 503 storage_encryption_failed response for records without showing content", async () => {
    const status = makeStatus({ enabled: true, active: true });
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse(
          {
            error: {
              message:
                "Antigravity HTTP diagnostics content cannot be decrypted with the configured STORAGE_ENCRYPTION_KEY.",
              type: "server_error",
              details: { code: "storage_encryption_failed" },
            },
            requestId: "req-503",
          },
          { status: 503 }
        );
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Could not load captured attempts")).toBeTruthy();
    expect(
      screen.getByText(
        "Stored diagnostics content cannot be decrypted with the configured STORAGE_ENCRYPTION_KEY. Check the key or clear the stored records."
      )
    ).toBeTruthy();
    expect(screen.queryByText("Request headers")).toBeNull();
  });

  it("explains a 503 legacy_plaintext response for details without showing content", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({ id: "record-legacy" });
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-legacy") {
        return jsonResponse(
          {
            error: {
              message:
                "Antigravity HTTP diagnostics content is stored without encryption and cannot be served.",
              type: "server_error",
              details: { code: "legacy_plaintext" },
            },
            requestId: "req-legacy",
          },
          { status: 503 }
        );
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect record record-legacy" }));

    expect(
      await screen.findByText(
        "Stored diagnostics content is unencrypted and is not served. Configure STORAGE_ENCRYPTION_KEY to migrate legacy rows, or clear the records."
      )
    ).toBeTruthy();
    expect(screen.queryByText("Request headers")).toBeNull();
    expect(screen.queryByText("__FAKE_ACCESS_TOKEN__")).toBeNull();
  });

  it("explains a 503 storage error on export and does not download a file", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({ id: "record-export-fail" });
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [summary],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      if (pathname === "/api/diagnostics/antigravity-http/export") {
        return jsonResponse(
          {
            error: {
              message:
                "Antigravity HTTP diagnostics content cannot be decrypted: STORAGE_ENCRYPTION_KEY is not configured.",
              type: "server_error",
              details: { code: "storage_encryption_key_missing" },
            },
            requestId: "req-export",
          },
          { status: 503 }
        );
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(<AntigravityHttpDiagnosticsPanel />);
    await screen.findByRole("button", { name: "Inspect record record-export-fail" });
    fireEvent.click(screen.getByLabelText("Select record record-export-fail"));
    const exportButton = screen.getByRole("button", {
      name: "Export selected",
    }) as HTMLButtonElement;
    await waitFor(() => expect(exportButton.disabled).toBe(false));
    fireEvent.click(exportButton);

    expect(
      await screen.findByText(
        "Antigravity diagnostics requires STORAGE_ENCRYPTION_KEY: content cannot be stored or decrypted without it."
      )
    ).toBeTruthy();
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("clears loaded records and details when a refresh fails with a storage encryption error", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const summary = makeSummary({ id: "record-clear" });
    const detail = makeDetail({ id: "record-clear" });
    let recordsAttempts = 0;
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        recordsAttempts += 1;
        if (recordsAttempts === 1) {
          return jsonResponse({
            data: [summary],
            meta: { total: 1, limit: 50, offset: 0, order: "desc" },
          });
        }
        return jsonResponse(
          {
            error: {
              message:
                "Antigravity HTTP diagnostics content cannot be decrypted with the configured STORAGE_ENCRYPTION_KEY.",
              type: "server_error",
              details: { code: "storage_encryption_failed" },
            },
            requestId: "req-refresh",
          },
          { status: 503 }
        );
      }
      if (pathname === "/api/diagnostics/antigravity-http/records/record-clear") {
        return jsonResponse({ data: detail });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect record record-clear" }));
    expect(await screen.findByText("Bearer __FAKE_ACCESS_TOKEN__")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(
      await screen.findByText(
        "Stored diagnostics content cannot be decrypted with the configured STORAGE_ENCRYPTION_KEY. Check the key or clear the stored records."
      )
    ).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByText("Bearer __FAKE_ACCESS_TOKEN__")).toBeNull();
    });
    expect(screen.queryByText("Request headers")).toBeNull();
    expect(screen.queryByRole("button", { name: "Inspect record record-clear" })).toBeNull();
  });

  it("warns about legacy unencrypted records reported by the status", async () => {
    const status = makeStatus({
      storageEncryption: {
        algorithm: "aes-256-gcm",
        keyAvailable: true,
        legacyPlaintextRecords: 3,
      },
    });
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("3 legacy unencrypted records detected")).toBeTruthy();
    expect(
      screen.getByText(
        "Unencrypted diagnostic rows are not served. Configure STORAGE_ENCRYPTION_KEY so they are migrated to ciphertext, or clear the records."
      )
    ).toBeTruthy();
  });

  it("shows Base64 encoding and exact capture for binary bodies and downloads the restored bytes", async () => {
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-binary",
      state: "complete",
      outcome: "success",
      requestTruncated: false,
      requestBodyStatus: "captured",
      requestBodyReason: null,
      requestBodyEncoding: "base64",
      requestBodyCapture: "exact",
      requestBytes: 3,
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, { requestBody: "/wCA" });
    mockRecordFetch(summary, detail);
    const download = stubDownloadUrls();
    let downloadedFilename = "";
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      downloadedFilename = this.download;
    });

    try {
      render(<AntigravityHttpDiagnosticsPanel />);
      expect(
        await screen.findByRole("button", { name: "Inspect record record-binary" })
      ).toBeTruthy();
      expect(screen.getAllByText("Base64").length).toBeGreaterThanOrEqual(1);
      expect(screen.getAllByText("Exact").length).toBeGreaterThanOrEqual(1);

      fireEvent.click(screen.getByRole("button", { name: "Inspect record record-binary" }));

      expect(await screen.findByText("Base64 (exact bytes)")).toBeTruthy();
      expect(screen.getByText("Exact bytes")).toBeTruthy();
      expect(
        screen.getByText("Binary preview (hex; the exact bytes are available below)")
      ).toBeTruthy();
      expect(screen.getByText("ff 00 80")).toBeTruthy();
      expect(
        screen.getByText(
          /Stored as Base64 of the exact captured bytes\. Decode Base64 to restore them/
        )
      ).toBeTruthy();

      const downloadButton = screen.getByRole("button", { name: "Download exact bytes" });
      fireEvent.click(downloadButton);

      expect(download.createObjectURL).toHaveBeenCalledTimes(1);
      const blob = download.getBlob();
      expect(blob?.size).toBe(3);
      expect(blob?.type).toBe("application/octet-stream");
      expect(download.revokeObjectURL).toHaveBeenCalledWith("blob:request-body");
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(downloadedFilename).toBe("request-body-record-binary.bin");
    } finally {
      download.restore();
    }
  });

  it("shows UTF-8 exact capture with a lossless text preview and restore hint", async () => {
    const body = JSON.stringify({ prompt: "Привет" });
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-utf8",
      state: "complete",
      outcome: "success",
      requestBodyStatus: "captured",
      requestBodyEncoding: "utf8",
      requestBodyCapture: "exact",
      requestBytes: new TextEncoder().encode(body).length,
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, { requestBody: body });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(await screen.findByRole("button", { name: "Inspect record record-utf8" })).toBeTruthy();
    expect(screen.getAllByText("UTF-8").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Exact").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Inspect record record-utf8" }));

    expect(await screen.findByText("UTF-8 text")).toBeTruthy();
    expect(screen.getByText("Exact bytes")).toBeTruthy();
    expect(screen.getByText(/Привет/)).toBeTruthy();
    expect(
      screen.getByText(
        "Stored as UTF-8 text. Encoding it back as UTF-8 reproduces the exact stored bytes."
      )
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download exact bytes" })).toBeNull();
  });

  it("shows a decoded Base64 text preview without hiding the exact-bytes download", async () => {
    const body = JSON.stringify({ text: "__FAKE_B64_TEXT__" });
    const encoded = Buffer.from(body, "utf8").toString("base64");
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-b64-text",
      state: "complete",
      outcome: "success",
      requestBodyStatus: "captured",
      requestBodyEncoding: "base64",
      requestBodyCapture: "exact",
      requestBytes: new TextEncoder().encode(body).length,
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, { requestBody: encoded });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Inspect record record-b64-text" }));

    expect(
      await screen.findByText("Decoded preview (from Base64; the exact bytes are available below)")
    ).toBeTruthy();
    expect(screen.getByText(/__FAKE_B64_TEXT__/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download exact bytes" })).toBeTruthy();
  });

  it("marks a reconstructed FormData body and never claims byte-exact multipart", async () => {
    const body =
      '------formdata-fake\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n__FAKE_FORM__\r\n------formdata-fake--\r\n';
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-formdata",
      state: "complete",
      outcome: "success",
      requestBodyStatus: "captured",
      requestBodyEncoding: "utf8",
      requestBodyCapture: "reconstructed",
      requestBytes: new TextEncoder().encode(body).length,
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, { requestBody: body });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(
      await screen.findByRole("button", { name: "Inspect record record-formdata" })
    ).toBeTruthy();
    expect(screen.getAllByText("Reconstructed").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Inspect record record-formdata" }));

    expect(await screen.findByText("Reconstructed request body")).toBeTruthy();
    expect(
      screen.getByText(
        "The request body is a separately serialized FormData copy. Its multipart boundary and part headers may differ from what the transport sent; it is not a byte-for-byte copy."
      )
    ).toBeTruthy();
    expect(screen.getByText("Reconstructed (FormData)")).toBeTruthy();
    expect(screen.getByText(/reproduces only this stored copy/)).toBeTruthy();
    expect(screen.getByText(/__FAKE_FORM__/)).toBeTruthy();
    expect(screen.queryByText("Exact")).toBeNull();
    expect(screen.queryByText("Exact bytes")).toBeNull();
  });

  it("labels legacy captures as unknown fidelity instead of exact", async () => {
    const body = '{"legacy":true}';
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-legacy-capture",
      state: "complete",
      outcome: "success",
      requestBodyStatus: "captured",
      requestBodyEncoding: null,
      requestBodyCapture: "legacy",
      requestBytes: new TextEncoder().encode(body).length,
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, { requestBody: body });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);
    expect(
      await screen.findByRole("button", { name: "Inspect record record-legacy-capture" })
    ).toBeTruthy();
    expect(screen.getAllByText("Legacy").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Inspect record record-legacy-capture" }));

    expect(await screen.findByText("Legacy request body capture")).toBeTruthy();
    expect(screen.getByText(/do not treat it as an exact copy/)).toBeTruthy();
    expect(screen.getByText("Legacy (fidelity unknown)")).toBeTruthy();
    expect(screen.getByText("Assumed UTF-8 (legacy record)")).toBeTruthy();
    expect(screen.getByText(/cannot be reconstructed exactly/)).toBeTruthy();
    expect(screen.getByText(/"legacy"/)).toBeTruthy();
    expect(screen.queryByText("Exact")).toBeNull();
    expect(screen.queryByText("Exact bytes")).toBeNull();
    expect(screen.queryByText("UTF-8")).toBeNull();
  });

  it("shows an incomplete streamed body with its reason, prefix preview and unknown total length", async () => {
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-stream-incomplete",
      state: "incomplete",
      outcome: "success",
      status: 200,
      requestTruncated: false,
      requestBodyStatus: "incomplete",
      requestBodyReason: "stream_not_consumed",
      requestBytes: null,
      requestBodyEncoding: "base64",
      requestBodyCapture: "exact",
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, {
      requestBody: Buffer.from([255, 0, 128]).toString("base64"),
    });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(
      await screen.findByText(
        "Request body incomplete: the transport finished without reading the request body stream"
      )
    ).toBeTruthy();
    expect(screen.getAllByText("Incomplete").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Complete")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Inspect record record-stream-incomplete" })
    );

    expect(await screen.findByText("This record is incomplete")).toBeTruthy();
    expect(
      screen.getByText(
        "This record is incomplete: the request body was only partially captured (the transport finished without reading the request body stream). Only the saved byte prefix is available; the full length may be unknown."
      )
    ).toBeTruthy();
    expect(
      screen.getAllByText("Reason: the transport finished without reading the request body stream")
        .length
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("ff 00 80")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download exact bytes" })).toBeTruthy();
    expect(screen.getByText(/Stored as Base64 of the exact captured bytes/)).toBeTruthy();
    expect(screen.queryByText("Complete")).toBeNull();
  });

  it("shows a pending streamed body as collecting in the list and details", async () => {
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-stream-pending",
      state: "in_progress",
      outcome: "in_progress",
      status: null,
      requestBodyStatus: "pending",
      requestBodyReason: null,
      requestBytes: null,
      requestBodyEncoding: null,
      requestBodyCapture: null,
      hasRequestBody: false,
      hasResponseBody: false,
      hasResponseHeaders: false,
      hasResponseFragments: false,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, {
      requestBody: null,
      requestHeaders: null,
      responseHeaders: null,
      responseBody: null,
      responseFragments: null,
    });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Request body collecting")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Inspect record record-stream-pending" }));

    expect(await screen.findByText("Request body is still collecting")).toBeTruthy();
    expect(screen.getByText(/Refresh to see the final capture/)).toBeTruthy();
    expect(
      screen.getByText("The request body is still being collected from the request stream.")
    ).toBeTruthy();
    expect(screen.queryByText("Base64")).toBeNull();
    expect(screen.queryByRole("button", { name: "Download exact bytes" })).toBeNull();
  });

  it("shows a truncated Base64 prefix with the record size reason and a restore hint", async () => {
    const summaryOverrides: Partial<DiagnosticsAttemptSummary> = {
      id: "record-truncated-prefix",
      state: "truncated",
      outcome: "success",
      requestTruncated: true,
      requestBodyStatus: "truncated",
      requestBodyReason: "max_record_bytes",
      requestBytes: 1000,
      requestBodyEncoding: "base64",
      requestBodyCapture: "exact",
      hasRequestBody: true,
    };
    const summary = makeSummary(summaryOverrides);
    const detail = makeDetail(summaryOverrides, {
      requestBody: Buffer.from([255, 0, 128]).toString("base64"),
    });
    mockRecordFetch(summary, detail);

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Request truncated")).toBeTruthy();
    expect(screen.getByText("Reason: record size limit reached")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Inspect record record-truncated-prefix" }));

    expect(await screen.findByText("ff 00 80")).toBeTruthy();
    expect(screen.getAllByText("Truncated").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Reason: record size limit reached").length).toBeGreaterThanOrEqual(
      1
    );
    expect(screen.getByText(/only the saved byte prefix is available/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download exact bytes" })).toBeTruthy();
  });

  it("rejects a record with an unknown request body encoding as an invalid API response", async () => {
    const status = makeStatus({ enabled: true, active: true });
    const badRecord = {
      ...makeSummary({ id: "record-bad-encoding" }),
      requestBodyEncoding: "hex",
    };
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: status });
      }
      if (pathname === "/api/diagnostics/antigravity-http/records") {
        return jsonResponse({
          data: [badRecord],
          meta: { total: 1, limit: 50, offset: 0, order: "desc" },
        });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Could not load captured attempts")).toBeTruthy();
    expect(screen.getByText("The diagnostics API returned an unexpected response.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Inspect record/ })).toBeNull();
  });

  it("rejects a status response that omits the request body encoding and capture contract", async () => {
    const rawStatus = JSON.parse(JSON.stringify(makeStatus())) as {
      supported: Record<string, unknown>;
    };
    delete rawStatus.supported.requestBodyEncodings;
    delete rawStatus.supported.requestBodyCaptures;
    mockFetch((url) => {
      const { pathname } = apiPath(url);
      if (pathname === "/api/diagnostics/antigravity-http/status") {
        return jsonResponse({ data: rawStatus });
      }
      return jsonResponse({ error: { message: "unexpected request" } }, { status: 500 });
    });

    render(<AntigravityHttpDiagnosticsPanel />);

    expect(await screen.findByText("Could not load diagnostics status")).toBeTruthy();
    expect(screen.getByText("The diagnostics API returned an unexpected response.")).toBeTruthy();
  });
});

function initMethodOf(init: RequestInit): string {
  return (init.method ?? "GET").toUpperCase();
}
