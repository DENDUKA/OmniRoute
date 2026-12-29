import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SIDEBAR_SECTIONS } from "../../../src/shared/constants/sidebarVisibility/sections.ts";
import type {
  SidebarItemDefinition,
  SidebarSectionChild,
} from "../../../src/shared/constants/sidebarVisibility/types.ts";
import { resolveIcon } from "../../../src/shared/constants/iconMap.ts";
import { classifyRoute } from "../../../src/server/authz/classify.ts";
import { isAlwaysProtectedPath } from "../../../src/server/authz/routeGuard.ts";
import {
  DEFAULT_FILTER_DRAFT,
  buildExportSearchParams,
  buildRecordsSearchParams,
  draftToQuery,
  isQueryFiltered,
} from "../../../src/shared/components/antigravityHttpDiagnostics/query.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const PAGE_PATH = "/dashboard/logs/antigravity-http";
const API_PREFIX = "/api/diagnostics/antigravity-http";

function collectItems(children: readonly SidebarSectionChild[]): SidebarItemDefinition[] {
  const items: SidebarItemDefinition[] = [];
  for (const child of children) {
    if ("items" in child) items.push(...child.items);
    else items.push(child);
  }
  return items;
}

test("the panel page exists under the logs section and is linked in the sidebar", () => {
  const pageFile = path.join(
    REPO_ROOT,
    "src",
    "app",
    "(dashboard)",
    "dashboard",
    "logs",
    "antigravity-http",
    "page.tsx"
  );
  assert.equal(fs.existsSync(pageFile), true, "panel page.tsx must exist");

  const items = SIDEBAR_SECTIONS.flatMap((section) => collectItems(section.children));
  const item = items.find((entry) => entry.href === PAGE_PATH);
  assert.ok(item, "sidebar must link to the diagnostics panel");
  assert.equal(item.id, "antigravity-http-diagnostics");
  assert.equal(item.i18nKey, "antigravityHttpDiagnostics");
  assert.equal(item.subtitleKey, "antigravityHttpDiagnosticsSubtitle");
  assert.equal(item.icon, "network_ping");
  assert.ok(resolveIcon(item.icon), "sidebar icon must exist in ICON_MAP");

  const en = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "src", "i18n", "messages", "en.json"), "utf8")
  );
  assert.equal(typeof en.sidebar.antigravityHttpDiagnostics, "string");
  assert.equal(typeof en.sidebar.antigravityHttpDiagnosticsSubtitle, "string");
  assert.equal(typeof en.antigravityHttpDiagnostics.title, "string");
  assert.equal(typeof en.antigravityHttpDiagnostics.infoDescription, "string");
  for (const key of [
    "storageEncryptionKeyMissingTitle",
    "storageEncryptionKeyMissingDescription",
    "storageEncryptionLegacyWarningTitle",
    "recordsLockedKeyMissingTitle",
    "errorKeyMissing",
    "errorEncryptionFailed",
    "errorLegacyPlaintext",
    "detailIncompleteTitle",
    "detailIncompleteRequestBodyDescription",
    "requestBodyUnavailableBadge",
    "requestBodySkippedBadge",
    "requestBodyReasonLine",
    "requestBodyStatus_unavailable",
    "requestBodyStatus_pending",
    "requestBodyStatus_incomplete",
    "requestBodyReason_body_read_failed",
    "requestBodyReason_legacy_not_recorded",
    "requestBodyReason_stream_error",
    "requestBodyReason_stream_cancelled",
    "requestBodyReason_stream_not_consumed",
    "requestBodyReason_transport_error",
    "requestBodyEncodingLabel",
    "requestBodyCaptureLabel",
    "requestBodyEncoding_utf8",
    "requestBodyEncoding_base64",
    "requestBodyCapture_exact",
    "requestBodyCapture_reconstructed",
    "requestBodyCapture_legacy",
    "requestBodyEncodingBadge_utf8",
    "requestBodyEncodingBadge_base64",
    "requestBodyCaptureBadge_exact",
    "requestBodyCaptureBadge_reconstructed",
    "requestBodyCaptureBadge_legacy",
    "requestBodyPendingBadge",
    "requestBodyIncompleteBadge",
    "requestBodyDecodedPreviewLabel",
    "requestBodyBinaryPreviewLabel",
    "requestBodyBase64Invalid",
    "downloadRequestBody",
    "requestBodyRestoreUtf8",
    "requestBodyRestoreBase64",
    "requestBodyRestoreReconstructed",
    "requestBodyRestoreLegacy",
    "detailRequestBodyPendingTitle",
    "detailIncompleteRequestBodyIncompleteDescription",
    "detailIncompleteRequestBodyPendingDescription",
    "detailReconstructedTitle",
    "detailReconstructedDescription",
    "detailLegacyCaptureTitle",
    "detailLegacyCaptureDescription",
    "responseBodyNotStoredBadge",
  ]) {
    assert.equal(
      typeof en.antigravityHttpDiagnostics[key],
      "string",
      `en.antigravityHttpDiagnostics.${key} must be defined`
    );
  }
});

test("the panel page and every diagnostics API stay management-authenticated", () => {
  assert.equal(classifyRoute(PAGE_PATH).routeClass, "MANAGEMENT");
  for (const suffix of [
    "/status",
    "/config",
    "/enable",
    "/disable",
    "/cleanup",
    "/records",
    "/records/record-1",
    "/export",
  ]) {
    const route = `${API_PREFIX}${suffix}`;
    assert.equal(classifyRoute(route).routeClass, "MANAGEMENT", `${route} must be MANAGEMENT`);
    assert.equal(isAlwaysProtectedPath(route), true, `${route} must be ALWAYS_PROTECTED`);
  }
  assert.equal(isAlwaysProtectedPath(PAGE_PATH), false, "dashboard page uses the dashboard guard");
});

test("draft filters validate and convert into the documented records query", () => {
  const invalidStatus = draftToQuery({ ...DEFAULT_FILTER_DRAFT, status: "99" });
  assert.equal(invalidStatus.ok, false);
  if (invalidStatus.ok === false) assert.equal(invalidStatus.error, "statusInvalid");

  const reversedRange = draftToQuery({
    ...DEFAULT_FILTER_DRAFT,
    from: "2026-01-01T12:00",
    to: "2026-01-01T11:00",
  });
  assert.equal(reversedRange.ok, false);
  if (reversedRange.ok === false) assert.equal(reversedRange.error, "rangeInvalid");

  const converted = draftToQuery({
    ...DEFAULT_FILTER_DRAFT,
    operation: " generate ",
    connectionId: " conn-1, conn-2 ",
    status: "429",
    state: "truncated",
    outcome: "http_error",
    background: "true",
    noLog: "false",
    logicalId: " logical-a ",
    model: " gemini-2.5-pro ",
    from: "2026-01-01T10:00",
    to: "2026-01-01T11:00",
    order: "asc",
    limit: 25,
  });
  assert.equal(converted.ok, true);
  if (converted.ok !== true) return;
  assert.equal(converted.query.offset, 0);
  assert.equal(converted.query.fromIso, new Date("2026-01-01T10:00").toISOString());
  assert.equal(converted.query.toIso, new Date("2026-01-01T11:00").toISOString());
  assert.equal(isQueryFiltered(converted.query), true);

  const params = buildRecordsSearchParams(converted.query);
  assert.equal(params.get("operation"), "generate");
  assert.equal(params.get("connectionId"), "conn-1, conn-2");
  assert.equal(params.get("status"), "429");
  assert.equal(params.get("state"), "truncated");
  assert.equal(params.get("outcome"), "http_error");
  assert.equal(params.get("background"), "true");
  assert.equal(params.get("noLog"), "false");
  assert.equal(params.get("logicalId"), "logical-a");
  assert.equal(params.get("model"), "gemini-2.5-pro");
  assert.equal(params.get("from"), converted.query.fromIso);
  assert.equal(params.get("to"), converted.query.toIso);
  assert.equal(params.get("order"), "asc");
  assert.equal(params.get("limit"), "25");
  assert.equal(params.get("offset"), "0");

  const defaultConverted = draftToQuery(DEFAULT_FILTER_DRAFT);
  assert.equal(defaultConverted.ok, true);
  if (defaultConverted.ok !== true) return;
  const defaultParams = buildRecordsSearchParams(defaultConverted.query);
  for (const omitted of [
    "operation",
    "connectionId",
    "status",
    "state",
    "outcome",
    "background",
    "noLog",
    "logicalId",
    "model",
    "from",
    "to",
  ]) {
    assert.equal(defaultParams.get(omitted), null, `${omitted} must be omitted when empty`);
  }
  assert.equal(defaultParams.get("order"), "desc");
  assert.equal(defaultParams.get("limit"), "50");
  assert.equal(defaultParams.get("offset"), "0");
  assert.equal(isQueryFiltered(defaultConverted.query), false);

  const exportParams = buildExportSearchParams(["record-1", "attempt-2"]);
  assert.equal(exportParams.get("ids"), "record-1,attempt-2");
});
