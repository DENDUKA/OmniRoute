"use client";

import { useLocale, useTranslations } from "next-intl";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Notice from "@/shared/components/Notice";
import { useDisplayTimeZone } from "@/shared/hooks/useDisplayTimeZone";
import { isAccessDenied, type DiagnosticsApiError } from "./api";
import {
  ObservationBadge,
  OutcomeBadge,
  RequestBodyCaptureBadge,
  RequestBodyEncodingBadge,
  RequestBodyStatusBadge,
  StateBadge,
  TransportBadge,
} from "./AttemptBadges";
import { decodeStoredRequestBody } from "./body";
import { describeApiError } from "./errors";
import { formatBody, formatBytes, formatDateTimeMs, formatDuration, formatNumber } from "./format";
import {
  observationDescriptionKey,
  requestBodyCaptureLabelKey,
  requestBodyEncodingLabelKey,
  requestBodyReasonLabelKey,
} from "./labels";
import type { DiagnosticsAttemptDetail } from "./types";

type AttemptDetailCardProps = {
  selectedRecordId: string | null;
  detail: DiagnosticsAttemptDetail | null;
  loading: boolean;
  error: DiagnosticsApiError | null;
  onRetry: () => void;
};

function MetaItem({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-text-muted">{term}</dt>
      <dd className="break-words text-sm text-text">{children}</dd>
    </div>
  );
}

function headerValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function HeadersSection({
  title,
  headers,
}: {
  title: string;
  headers: Record<string, string> | null;
}) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const entries = headers ? Object.entries(headers) : [];
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium text-text">{title}</h3>
      {entries.length === 0 ? (
        <p className="text-sm text-text-muted">{t("emptyHeaders")}</p>
      ) : (
        <div className="overflow-x-auto rounded border border-border">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr className="border-b border-border bg-surface-subtle">
                <th scope="col" className="px-3 py-2 font-medium text-text-muted">
                  {t("headerName")}
                </th>
                <th scope="col" className="px-3 py-2 font-medium text-text-muted">
                  {t("headerValue")}
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map(([name, value]) => (
                <tr key={name} className="border-b border-border last:border-b-0">
                  <th
                    scope="row"
                    className="whitespace-nowrap px-3 py-2 align-top font-mono font-normal text-text"
                    translate="no"
                  >
                    {name}
                  </th>
                  <td className="break-all px-3 py-2 align-top font-mono text-text" translate="no">
                    {headerValue(value)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function BodyBlock({
  title,
  body,
  emptyText,
  meta,
}: {
  title: string;
  body: string | null;
  emptyText: string;
  meta?: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-text">{title}</h3>
        {meta}
      </div>
      {body !== null && body !== "" ? (
        <pre
          className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-surface-subtle p-3 font-mono text-xs text-text"
          translate="no"
        >
          {formatBody(body)}
        </pre>
      ) : (
        <p className="text-sm text-text-muted">{emptyText}</p>
      )}
    </section>
  );
}

function requestBodyDownloadFilename(recordId: string): string {
  const safeId = recordId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "record";
  return `request-body-${safeId}.bin`;
}

function downloadExactBytes(bytes: Uint8Array, recordId: string): void {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const blob = new Blob([buffer], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = requestBodyDownloadFilename(recordId);
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

function RequestBodyBlock({
  detail,
  emptyText,
}: {
  detail: DiagnosticsAttemptDetail;
  emptyText: string;
}) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const locale = useLocale();
  const decoded = decodeStoredRequestBody(
    detail.requestBody,
    detail.requestBodyEncoding,
    detail.requestBodyCapture
  );
  const hasBody = detail.requestBody !== null && detail.requestBody !== "";
  const reasonKey = requestBodyReasonLabelKey(detail.requestBodyReason);
  const reasonText = reasonKey ? t(reasonKey) : (detail.requestBodyReason ?? t("unknownReason"));
  const restoreKey =
    detail.requestBodyCapture === "legacy"
      ? "requestBodyRestoreLegacy"
      : detail.requestBodyCapture === "reconstructed"
        ? "requestBodyRestoreReconstructed"
        : decoded.effectiveEncoding === "base64"
          ? "requestBodyRestoreBase64"
          : decoded.effectiveEncoding === "utf8"
            ? "requestBodyRestoreUtf8"
            : "";

  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium text-text">{t("detailRequestBody")}</h3>
        <Badge variant="default" size="sm">
          {formatBytes(detail.requestBytes, locale)}
        </Badge>
        <RequestBodyStatusBadge status={detail.requestBodyStatus} />
        <RequestBodyEncodingBadge encoding={detail.requestBodyEncoding} />
        <RequestBodyCaptureBadge capture={detail.requestBodyCapture} />
        {detail.requestTruncated ? (
          <Badge variant="warning" size="sm">
            {t("requestTruncated")}
          </Badge>
        ) : null}
        {detail.requestBodyReason ? (
          <span className="text-2xs text-text-muted">
            {t("requestBodyReasonLine", { reason: reasonText })}
          </span>
        ) : null}
      </div>
      {hasBody ? (
        <>
          {!decoded.bytesValid ? (
            <Notice variant="warning" icon="warning">
              {t("requestBodyBase64Invalid")}
            </Notice>
          ) : decoded.textPreview !== null ? (
            <>
              {decoded.effectiveEncoding === "base64" ? (
                <p className="text-xs text-text-muted">{t("requestBodyDecodedPreviewLabel")}</p>
              ) : null}
              <pre
                className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-surface-subtle p-3 font-mono text-xs text-text"
                translate="no"
              >
                {formatBody(decoded.textPreview)}
              </pre>
            </>
          ) : (
            <>
              <p className="text-xs text-text-muted">{t("requestBodyBinaryPreviewLabel")}</p>
              <pre
                className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-surface-subtle p-3 font-mono text-xs text-text"
                translate="no"
              >
                {decoded.hexPreview}
              </pre>
            </>
          )}
          {decoded.bytesValid && decoded.effectiveEncoding === "base64" && decoded.bytes ? (
            <div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => downloadExactBytes(decoded.bytes!, detail.id)}
              >
                {t("downloadRequestBody")}
              </Button>
            </div>
          ) : null}
          {restoreKey ? <p className="text-2xs text-text-muted">{t(restoreKey)}</p> : null}
        </>
      ) : (
        <p className="text-sm text-text-muted">{emptyText}</p>
      )}
    </section>
  );
}

export default function AttemptDetailCard({
  selectedRecordId,
  detail,
  loading,
  error,
  onRetry,
}: AttemptDetailCardProps) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const locale = useLocale();
  const timeZone = useDisplayTimeZone();

  if (!selectedRecordId && !loading && !error && !detail) {
    return (
      <Card title={t("detailCardTitle")} subtitle={t("detailCardSubtitle")}>
        <p className="text-sm text-text-muted">{t("detailEmpty")}</p>
      </Card>
    );
  }

  if (loading) {
    return (
      <Card title={t("detailCardTitle")} subtitle={t("detailCardSubtitle")}>
        <p role="status" className="text-sm text-text-muted">
          {t("loadingDetail")}
        </p>
      </Card>
    );
  }

  if (error) {
    const denied = isAccessDenied(error);
    return (
      <Card title={t("detailCardTitle")} subtitle={t("detailCardSubtitle")}>
        <Notice
          variant="critical"
          icon="error"
          title={denied ? t("accessDeniedTitle") : t("detailErrorTitle")}
          actions={
            denied ? undefined : (
              <Button variant="outline" size="sm" onClick={onRetry}>
                {t("retry")}
              </Button>
            )
          }
        >
          {denied
            ? t("accessDeniedDescription")
            : describeApiError(error, {
                network: t("networkError"),
                invalidResponse: t("invalidResponse"),
                fallback: t("apiErrorFallback"),
                notFound: t("recordNotFound"),
                keyMissing: t("errorKeyMissing"),
                encryptionFailed: t("errorEncryptionFailed"),
                legacyPlaintext: t("errorLegacyPlaintext"),
              })}
        </Notice>
      </Card>
    );
  }

  if (!detail) {
    return (
      <Card title={t("detailCardTitle")} subtitle={t("detailCardSubtitle")}>
        <p className="text-sm text-text-muted">{t("detailEmpty")}</p>
      </Card>
    );
  }

  const skipped = detail.noLog || detail.state === "skipped";
  const truncated = detail.requestTruncated || detail.responseTruncated;
  const fragments = detail.responseFragments ?? [];
  const observationDescription = observationDescriptionKey(detail.observationPoint);
  const hasResponseBody = detail.responseBody !== null && detail.responseBody !== "";
  const requestBodyUnavailable = detail.requestBodyStatus === "unavailable";
  const requestBodyIncomplete = detail.requestBodyStatus === "incomplete";
  const requestBodyPending = detail.requestBodyStatus === "pending";
  const incomplete = detail.state === "incomplete";
  const requestBodyReasonKey = requestBodyReasonLabelKey(detail.requestBodyReason);
  const requestBodyReasonText = requestBodyReasonKey
    ? t(requestBodyReasonKey)
    : (detail.requestBodyReason ?? t("none"));
  const requestBodyEncodingKey = requestBodyEncodingLabelKey(detail.requestBodyEncoding);
  const requestBodyEncodingText = requestBodyEncodingKey
    ? t(requestBodyEncodingKey)
    : detail.requestBody !== null && detail.requestBodyEncoding === null
      ? t("requestBodyEncodingLegacyAssumed")
      : t("none");
  const requestBodyCaptureKey = requestBodyCaptureLabelKey(detail.requestBodyCapture);
  const requestBodyCaptureText = requestBodyCaptureKey ? t(requestBodyCaptureKey) : t("none");
  const requestBodyEmptyText =
    detail.requestBodyStatus === "unavailable"
      ? t("requestBodyUnavailableText", { reason: requestBodyReasonText })
      : detail.requestBodyStatus === "not_present"
        ? t("requestBodyNotPresentText")
        : detail.requestBodyStatus === "truncated"
          ? t("requestBodyTruncatedText", { reason: requestBodyReasonText })
          : detail.requestBodyStatus === "incomplete"
            ? t("requestBodyIncompleteText", { reason: requestBodyReasonText })
            : detail.requestBodyStatus === "pending"
              ? t("requestBodyPendingText")
              : t("emptyBody");
  const incompleteNoticeText = requestBodyUnavailable
    ? t("detailIncompleteRequestBodyDescription", { reason: requestBodyReasonText })
    : requestBodyIncomplete
      ? t("detailIncompleteRequestBodyIncompleteDescription", { reason: requestBodyReasonText })
      : requestBodyPending
        ? t("detailIncompleteRequestBodyPendingDescription")
        : t("detailIncompleteDescription");
  const noHttpResponse =
    detail.status === null &&
    (detail.outcome === "timeout" ||
      detail.outcome === "transport_error" ||
      detail.outcome === "cancelled");
  const responseEmptyText = noHttpResponse
    ? t("responseBodyNoResponseText")
    : t("responseBodyNotStoredText");

  return (
    <Card title={t("detailCardTitle")} subtitle={t("detailCardSubtitle")}>
      <div className="flex flex-col gap-5" aria-live="polite">
        <div className="flex flex-wrap items-center gap-2">
          <StateBadge state={detail.state} />
          <OutcomeBadge outcome={detail.outcome} />
          {detail.background ? (
            <Badge variant="info" size="sm">
              {t("backgroundBadge")}
            </Badge>
          ) : null}
          {detail.streaming ? (
            <Badge variant="default" size="sm">
              {t("streamingBadge")}
            </Badge>
          ) : null}
          {detail.retryReason ? (
            <Badge variant="warning" size="sm">
              {t("retryReason")}: <span translate="no">{detail.retryReason}</span>
            </Badge>
          ) : null}
        </div>

        {skipped ? (
          <Notice variant="info" icon="info" title={t("detailSkippedTitle")}>
            {t("detailSkippedDescription")}
          </Notice>
        ) : (
          <Notice variant="warning" icon="warning" title={t("unmaskedWarning")}>
            {t("detailUnmaskedNote")}
          </Notice>
        )}

        {truncated ? (
          <Notice variant="warning" icon="warning" title={t("detailTruncatedTitle")}>
            {t("detailTruncatedDescription")}
          </Notice>
        ) : null}

        {incomplete || requestBodyUnavailable || requestBodyIncomplete || requestBodyPending ? (
          <Notice
            variant="warning"
            icon="warning"
            title={
              requestBodyPending && !incomplete && !requestBodyUnavailable && !requestBodyIncomplete
                ? t("detailRequestBodyPendingTitle")
                : t("detailIncompleteTitle")
            }
          >
            {incompleteNoticeText}
          </Notice>
        ) : null}

        {detail.requestBodyCapture === "reconstructed" ? (
          <Notice variant="warning" icon="warning" title={t("detailReconstructedTitle")}>
            {t("detailReconstructedDescription")}
          </Notice>
        ) : null}

        {detail.requestBodyCapture === "legacy" ? (
          <Notice variant="warning" icon="warning" title={t("detailLegacyCaptureTitle")}>
            {t("detailLegacyCaptureDescription")}
          </Notice>
        ) : null}

        <section className="flex flex-col gap-2" aria-label={t("detailObservationTitle")}>
          <h3 className="text-sm font-medium text-text">{t("detailObservationTitle")}</h3>
          <div className="flex flex-wrap items-center gap-2">
            <ObservationBadge point={detail.observationPoint} />
            <TransportBadge transport={detail.transport} />
          </div>
          <p className="text-xs text-text-muted">
            {observationDescription ? t(observationDescription) : detail.observationPoint}
          </p>
        </section>

        <section className="flex flex-col gap-2" aria-label={t("detailMetadata")}>
          <h3 className="text-sm font-medium text-text">{t("detailMetadata")}</h3>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
            <MetaItem term={t("detailRecordId")}>
              <span className="font-mono text-xs" translate="no">
                {detail.id}
              </span>
            </MetaItem>
            <MetaItem term={t("detailAttemptId")}>
              <span className="font-mono text-xs" translate="no">
                {detail.attemptId}
              </span>
            </MetaItem>
            <MetaItem term={t("detailLogicalId")}>
              <span className="font-mono text-xs" translate="no">
                {detail.logicalId}
              </span>
            </MetaItem>
            <MetaItem term={t("attemptNumberLabel")}>
              {formatNumber(detail.attemptNumber, locale)}
            </MetaItem>
            <MetaItem term={t("retryReason")}>
              {detail.retryReason ? (
                <span className="font-mono text-xs" translate="no">
                  {detail.retryReason}
                </span>
              ) : (
                t("noRetryReason")
              )}
            </MetaItem>
            <MetaItem term={t("backgroundBadge")}>
              {detail.background ? t("yes") : t("no")}
            </MetaItem>
            <MetaItem term={t("detailNoLog")}>{detail.noLog ? t("yes") : t("no")}</MetaItem>
            <MetaItem term={t("detailOperation")}>
              <span translate="no">{detail.operation}</span>
            </MetaItem>
            <MetaItem term={t("detailProvider")}>
              <span translate="no">{detail.provider}</span>
            </MetaItem>
            <MetaItem term={t("detailConnectionId")}>
              {detail.connectionId ? (
                <span className="font-mono text-xs" translate="no">
                  {detail.connectionId}
                </span>
              ) : (
                t("none")
              )}
            </MetaItem>
            <MetaItem term={t("detailModel")}>
              {detail.model ? <span translate="no">{detail.model}</span> : t("none")}
            </MetaItem>
            <MetaItem term={t("detailMethod")}>
              {detail.method ? (
                <span className="font-mono text-xs" translate="no">
                  {detail.method}
                </span>
              ) : (
                t("none")
              )}
            </MetaItem>
            <MetaItem term={t("detailUrl")}>
              {detail.url ? (
                <span className="break-all font-mono text-xs" translate="no">
                  {detail.url}
                </span>
              ) : (
                t("none")
              )}
            </MetaItem>
            <MetaItem term={t("detailStartedAt")}>
              {formatDateTimeMs(detail.startedAt, locale, timeZone)}
            </MetaItem>
            <MetaItem term={t("detailEndedAt")}>
              {formatDateTimeMs(detail.endedAt, locale, timeZone)}
            </MetaItem>
            <MetaItem term={t("detailDuration")}>
              {formatDuration(detail.durationMs, locale)}
            </MetaItem>
            <MetaItem term={t("detailHttpStatus")}>
              {detail.status !== null ? formatNumber(detail.status, locale) : t("statusNone")}
            </MetaItem>
            <MetaItem term={t("detailOutcome")}>
              <OutcomeBadge outcome={detail.outcome} />
            </MetaItem>
            <MetaItem term={t("detailState")}>
              <StateBadge state={detail.state} />
            </MetaItem>
            <MetaItem term={t("detailStreaming")}>{detail.streaming ? t("yes") : t("no")}</MetaItem>
            <MetaItem term={t("detailRequestBytes")}>
              {formatBytes(detail.requestBytes, locale)}
            </MetaItem>
            <MetaItem term={t("detailResponseBytes")}>
              {formatBytes(detail.responseBytes, locale)}
            </MetaItem>
            <MetaItem term={t("requestTruncatedFlag")}>
              {detail.requestTruncated ? (
                <Badge variant="warning" size="sm">
                  {t("requestTruncated")}
                </Badge>
              ) : (
                t("notTruncated")
              )}
            </MetaItem>
            <MetaItem term={t("requestBodyStatusLabel")}>
              <RequestBodyStatusBadge status={detail.requestBodyStatus} />
            </MetaItem>
            <MetaItem term={t("requestBodyEncodingLabel")}>{requestBodyEncodingText}</MetaItem>
            <MetaItem term={t("requestBodyCaptureLabel")}>{requestBodyCaptureText}</MetaItem>
            <MetaItem term={t("requestBodyReasonLabel")}>
              {detail.requestBodyReason ? requestBodyReasonText : t("none")}
            </MetaItem>
            <MetaItem term={t("responseTruncatedFlag")}>
              {detail.responseTruncated ? (
                <Badge variant="warning" size="sm">
                  {t("responseTruncated")}
                </Badge>
              ) : (
                t("notTruncated")
              )}
            </MetaItem>
            <MetaItem term={t("detailCreatedAt")}>
              {formatDateTimeMs(detail.createdAt, locale, timeZone)}
            </MetaItem>
            <MetaItem term={t("detailUpdatedAt")}>
              {formatDateTimeMs(detail.updatedAt, locale, timeZone)}
            </MetaItem>
          </dl>
        </section>

        {detail.error ? (
          <section className="flex flex-col gap-2" aria-label={t("detailErrorSection")}>
            <h3 className="text-sm font-medium text-text">{t("detailErrorSection")}</h3>
            <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
              <MetaItem term={t("errorKind")}>
                <span translate="no">{detail.error.kind}</span>
              </MetaItem>
              <MetaItem term={t("errorName")}>
                {detail.error.name ? <span translate="no">{detail.error.name}</span> : t("none")}
              </MetaItem>
              <MetaItem term={t("errorMessage")}>
                {detail.error.message ? (
                  <span
                    className="whitespace-pre-wrap break-words font-mono text-xs"
                    translate="no"
                  >
                    {detail.error.message}
                  </span>
                ) : (
                  t("none")
                )}
              </MetaItem>
              <MetaItem term={t("errorCode")}>
                {detail.error.code ? (
                  <span className="font-mono text-xs" translate="no">
                    {detail.error.code}
                  </span>
                ) : (
                  t("none")
                )}
              </MetaItem>
            </dl>
          </section>
        ) : null}

        {skipped ? null : (
          <>
            <HeadersSection title={t("detailRequestHeaders")} headers={detail.requestHeaders} />
            <RequestBodyBlock detail={detail} emptyText={requestBodyEmptyText} />
            <HeadersSection title={t("detailResponseHeaders")} headers={detail.responseHeaders} />
            {hasResponseBody || fragments.length === 0 ? (
              <BodyBlock
                title={t("detailResponseBody")}
                body={detail.responseBody}
                emptyText={responseEmptyText}
                meta={
                  <>
                    <Badge variant="default" size="sm">
                      {formatBytes(detail.responseBytes, locale)}
                    </Badge>
                    {detail.responseTruncated ? (
                      <Badge variant="warning" size="sm">
                        {t("responseTruncated")}
                      </Badge>
                    ) : null}
                  </>
                }
              />
            ) : null}
            {fragments.length > 0 ? (
              <section className="flex flex-col gap-2" aria-label={t("detailResponseFragments")}>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-medium text-text">{t("detailResponseFragments")}</h3>
                  <Badge variant="default" size="sm">
                    {t("fragmentsCount", { count: fragments.length })}
                  </Badge>
                  {detail.responseTruncated ? (
                    <Badge variant="warning" size="sm">
                      {t("responseTruncated")}
                    </Badge>
                  ) : null}
                </div>
                <ol className="flex flex-col gap-2">
                  {fragments.map((fragment) => (
                    <li
                      key={`${fragment.seq}-${fragment.atMs}`}
                      className="rounded border border-border"
                    >
                      <div className="border-b border-border px-3 py-2 text-xs text-text-muted">
                        {t("fragmentHeader", {
                          seq: formatNumber(fragment.seq, locale),
                          at: formatNumber(fragment.atMs, locale),
                          bytes: formatNumber(fragment.bytes, locale),
                        })}
                      </div>
                      <pre
                        className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-xs text-text"
                        translate="no"
                      >
                        {formatBody(fragment.data)}
                      </pre>
                    </li>
                  ))}
                </ol>
              </section>
            ) : null}
          </>
        )}
      </div>
    </Card>
  );
}
