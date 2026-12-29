"use client";

import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@omniroute/ui-kit/table";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Checkbox from "@/shared/components/Checkbox";
import EmptyState from "@/shared/components/EmptyState";
import Input from "@/shared/components/Input";
import Notice from "@/shared/components/Notice";
import Select from "@/shared/components/Select";
import { useDisplayTimeZone } from "@/shared/hooks/useDisplayTimeZone";
import { isAccessDenied, type DiagnosticsApiError } from "./api";
import {
  ObservationBadge,
  OutcomeBadge,
  RequestBodyCaptureBadge,
  RequestBodyEncodingBadge,
  StateBadge,
  TransportBadge,
} from "./AttemptBadges";
import { describeApiError } from "./errors";
import { formatBytes, formatDateTime, formatDuration, formatNumber } from "./format";
import { requestBodyReasonLabelKey } from "./labels";
import {
  DEFAULT_FILTER_DRAFT,
  DEFAULT_QUERY,
  EXPORT_SELECTION_LIMIT,
  FILTER_LIMIT_OPTIONS,
  draftToQuery,
  hasFilters,
  isQueryFiltered,
  type DiagnosticsQuery,
  type FilterValidationKey,
  type RecordsFilterDraft,
} from "./query";
import {
  DEFAULT_OPERATIONS,
  OUTCOMES,
  RECORD_STATES,
  type DiagnosticsAttemptSummary,
  type DiagnosticsListMeta,
  type DiagnosticsStatus,
} from "./types";

type AttemptsPanelProps = {
  status: DiagnosticsStatus;
  records: DiagnosticsAttemptSummary[];
  meta: DiagnosticsListMeta | null;
  loading: boolean;
  error: DiagnosticsApiError | null;
  query: DiagnosticsQuery;
  onQueryChange: (query: DiagnosticsQuery) => void;
  selectedIds: ReadonlySet<string>;
  onToggleSelected: (id: string) => void;
  onClearSelection: () => void;
  selectedRecordId: string | null;
  onInspect: (id: string) => void;
  onExport: () => void;
  exporting: boolean;
  onRetry: () => void;
};

const VALIDATION_KEYS: Record<FilterValidationKey, string> = {
  statusInvalid: "filterStatusInvalid",
  fromInvalid: "filterFromInvalid",
  toInvalid: "filterToInvalid",
  rangeInvalid: "filterRangeInvalid",
  limitInvalid: "filterLimitInvalid",
};

function AttemptTable({
  rows,
  selectedIds,
  onToggleSelected,
  selectedRecordId,
  onInspect,
}: {
  rows: DiagnosticsAttemptSummary[];
  selectedIds: ReadonlySet<string>;
  onToggleSelected: (id: string) => void;
  selectedRecordId: string | null;
  onInspect: (id: string) => void;
}) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const locale = useLocale();
  const timeZone = useDisplayTimeZone();

  return (
    <Table density="compact" scrollbarLabel={t("tableLabel")}>
      <TableHeader>
        <TableRow>
          <TableHead className="w-10">{t("colSelect")}</TableHead>
          <TableHead>{t("colAttempt")}</TableHead>
          <TableHead>{t("colOperation")}</TableHead>
          <TableHead>{t("colStatus")}</TableHead>
          <TableHead>{t("colTiming")}</TableHead>
          <TableHead>{t("colObservation")}</TableHead>
          <TableHead>{t("colFlags")}</TableHead>
          <TableHead>{t("colAction")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((record) => {
          const selected = selectedRecordId === record.id;
          const skipped = record.noLog || record.state === "skipped";
          const requestBodyReasonKey = requestBodyReasonLabelKey(record.requestBodyReason);
          const requestBodyReasonText = requestBodyReasonKey
            ? t(requestBodyReasonKey)
            : (record.requestBodyReason ?? t("unknownReason"));
          const requestBodyUnavailable = record.requestBodyStatus === "unavailable";
          const requestBodyTruncated = record.requestBodyStatus === "truncated";
          const requestBodySkipped = record.requestBodyStatus === "skipped";
          const requestBodyPending = record.requestBodyStatus === "pending";
          const requestBodyIncomplete = record.requestBodyStatus === "incomplete";
          const responseBodyMissing =
            !skipped &&
            record.state !== "in_progress" &&
            !record.hasResponseBody &&
            !record.hasResponseFragments;
          return (
            <TableRow key={record.id} className={selected ? "bg-accent/5" : undefined}>
              <TableCell>
                <Checkbox
                  checked={selectedIds.has(record.id)}
                  onChange={() => onToggleSelected(record.id)}
                  aria-label={t("selectRecord", { id: record.id })}
                />
              </TableCell>
              <TableCell>
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-mono text-xs">
                      {t("attemptNumber", { number: record.attemptNumber })}
                    </span>
                    {record.background ? (
                      <Badge variant="info" size="sm">
                        {t("backgroundBadge")}
                      </Badge>
                    ) : null}
                    {record.streaming ? (
                      <Badge variant="default" size="sm">
                        {t("streamingBadge")}
                      </Badge>
                    ) : null}
                    {skipped ? (
                      <Badge variant="info" size="sm">
                        {t("skippedBadge")}
                      </Badge>
                    ) : null}
                  </div>
                  <code
                    className="max-w-56 truncate text-2xs text-text-muted"
                    translate="no"
                    title={record.logicalId}
                  >
                    {record.logicalId}
                  </code>
                  {record.retryReason ? (
                    <span className="text-2xs text-text-muted">
                      {t("retryReason")}: <span translate="no">{record.retryReason}</span>
                    </span>
                  ) : null}
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-col gap-1">
                  <span translate="no">{record.operation}</span>
                  <span className="text-2xs text-text-muted">
                    {record.model ? <span translate="no">{record.model}</span> : t("none")}
                    {" · "}
                    <span translate="no">{record.connectionId ?? t("none")}</span>
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1">
                  <span className="font-mono text-xs">
                    {record.status !== null ? formatNumber(record.status, locale) : t("statusNone")}
                  </span>
                  <OutcomeBadge outcome={record.outcome} />
                  <StateBadge state={record.state} />
                  {record.error ? (
                    <Badge variant="error" size="sm">
                      {t("errorBadge")}
                    </Badge>
                  ) : null}
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-col gap-1 text-xs">
                  <span>{formatDateTime(record.startedAt, locale, timeZone)}</span>
                  <span className="text-text-muted">
                    {t("duration")}: {formatDuration(record.durationMs, locale)}
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-col items-start gap-1">
                  <ObservationBadge point={record.observationPoint} />
                  <TransportBadge transport={record.transport} />
                </div>
              </TableCell>
              <TableCell>
                <div className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-1">
                    <RequestBodyEncodingBadge encoding={record.requestBodyEncoding} />
                    <RequestBodyCaptureBadge capture={record.requestBodyCapture} />
                    {requestBodyPending ? (
                      <Badge variant="info" size="sm">
                        {t("requestBodyPendingBadge")}
                      </Badge>
                    ) : null}
                    {requestBodyIncomplete ? (
                      <Badge variant="warning" size="sm">
                        {t("requestBodyIncompleteBadge", { reason: requestBodyReasonText })}
                      </Badge>
                    ) : null}
                    {requestBodyUnavailable ? (
                      <Badge variant="warning" size="sm">
                        {t("requestBodyUnavailableBadge", { reason: requestBodyReasonText })}
                      </Badge>
                    ) : null}
                    {requestBodySkipped ? (
                      <Badge variant="info" size="sm">
                        {t("requestBodySkippedBadge", { reason: requestBodyReasonText })}
                      </Badge>
                    ) : null}
                    {record.requestTruncated ? (
                      <Badge variant="warning" size="sm">
                        {t("requestTruncated")}
                      </Badge>
                    ) : null}
                    {record.responseTruncated ? (
                      <Badge variant="warning" size="sm">
                        {t("responseTruncated")}
                      </Badge>
                    ) : null}
                    {responseBodyMissing ? (
                      <Badge variant="default" size="sm">
                        {t("responseBodyNotStoredBadge")}
                      </Badge>
                    ) : null}
                    {record.responseFragmentCount > 0 ? (
                      <Badge variant="default" size="sm">
                        {t("fragmentsCount", { count: record.responseFragmentCount })}
                      </Badge>
                    ) : null}
                  </div>
                  {requestBodyTruncated ? (
                    <span className="text-2xs text-text-muted">
                      {t("requestBodyReasonLine", { reason: requestBodyReasonText })}
                    </span>
                  ) : null}
                  <span className="text-2xs text-text-muted">
                    {t("bytesRequest")}: {formatBytes(record.requestBytes, locale)}
                  </span>
                  <span className="text-2xs text-text-muted">
                    {t("bytesResponse")}: {formatBytes(record.responseBytes, locale)}
                  </span>
                </div>
              </TableCell>
              <TableCell>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onInspect(record.id)}
                  aria-label={t("inspectRecord", { id: record.id })}
                  aria-pressed={selected}
                >
                  {t("inspect")}
                </Button>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

export default function AttemptsPanel({
  status,
  records,
  meta,
  loading,
  error,
  query,
  onQueryChange,
  selectedIds,
  onToggleSelected,
  onClearSelection,
  selectedRecordId,
  onInspect,
  onExport,
  exporting,
  onRetry,
}: AttemptsPanelProps) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const locale = useLocale();
  const [draft, setDraft] = useState<RecordsFilterDraft>(() => ({ ...DEFAULT_FILTER_DRAFT }));
  const [filterError, setFilterError] = useState<FilterValidationKey | null>(null);
  const [groupByLogical, setGroupByLogical] = useState(true);

  const operations = status.supported.operations.length
    ? status.supported.operations
    : DEFAULT_OPERATIONS;

  const groups = useMemo(() => {
    const map = new Map<string, DiagnosticsAttemptSummary[]>();
    for (const record of records) {
      const list = map.get(record.logicalId);
      if (list) list.push(record);
      else map.set(record.logicalId, [record]);
    }
    return Array.from(map.entries()).map(([logicalId, rows]) => {
      const sorted = [...rows].sort(
        (left, right) =>
          left.attemptNumber - right.attemptNumber || left.startedAt.localeCompare(right.startedAt)
      );
      return {
        logicalId,
        rows: sorted,
        background: rows.every((row) => row.background),
        operation: rows[0]?.operation ?? "",
      };
    });
  }, [records]);

  function updateDraft<K extends keyof RecordsFilterDraft>(field: K, value: RecordsFilterDraft[K]) {
    setDraft((prev) => ({ ...prev, [field]: value }));
    setFilterError(null);
  }

  function handleApply(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const converted = draftToQuery(draft);
    if (converted.ok === false) {
      setFilterError(converted.error);
      return;
    }
    setFilterError(null);
    onQueryChange(converted.query);
  }

  function handleReset() {
    setDraft({ ...DEFAULT_FILTER_DRAFT });
    setFilterError(null);
    onQueryChange({ ...DEFAULT_QUERY });
  }

  const selectedCount = selectedIds.size;
  const exportAllowed =
    selectedCount > 0 && selectedCount <= EXPORT_SELECTION_LIMIT && !exporting && !loading;
  const filtered = isQueryFiltered(query) || hasFilters(draft);
  const total = meta?.total ?? records.length;
  const offset = meta?.offset ?? query.offset;
  const limit = meta?.limit ?? query.limit;
  const from = total === 0 ? 0 : Math.min(offset + 1, total);
  const to = Math.min(offset + records.length, total);
  const hasNext = offset + limit < total;
  const denied = error ? isAccessDenied(error) : false;

  return (
    <Card title={t("recordsCardTitle")} subtitle={t("recordsCardSubtitle")}>
      <div className="flex flex-col gap-5">
        <form className="flex flex-col gap-4" onSubmit={handleApply} noValidate>
          <h3 className="text-sm font-medium text-text">{t("filtersTitle")}</h3>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Select
              native
              label={t("filterOperation")}
              name="filter-operation"
              value={draft.operation}
              onChange={(event) => updateDraft("operation", event.target.value)}
              options={[
                { value: "", label: t("allOperations") },
                ...operations.map((operation) => ({ value: operation, label: operation })),
              ]}
            />
            <Input
              label={t("filterConnection")}
              placeholder={t("filterConnectionPlaceholder")}
              name="filter-connection-id"
              autoComplete="off"
              spellCheck={false}
              value={draft.connectionId}
              onChange={(event) => updateDraft("connectionId", event.target.value)}
            />
            <Input
              label={t("filterStatus")}
              placeholder={t("filterStatusPlaceholder")}
              type="number"
              min={100}
              max={599}
              step={1}
              name="filter-status"
              autoComplete="off"
              value={draft.status}
              onChange={(event) => updateDraft("status", event.target.value)}
            />
            <Select
              native
              label={t("filterBackground")}
              name="filter-background"
              value={draft.background}
              onChange={(event) =>
                updateDraft("background", event.target.value as RecordsFilterDraft["background"])
              }
              options={[
                { value: "", label: t("allAttempts") },
                { value: "false", label: t("onlyClientRequests") },
                { value: "true", label: t("onlyBackground") },
              ]}
            />
            <Input
              label={t("filterFrom")}
              type="datetime-local"
              name="filter-from"
              autoComplete="off"
              value={draft.from}
              onChange={(event) => updateDraft("from", event.target.value)}
            />
            <Input
              label={t("filterTo")}
              type="datetime-local"
              name="filter-to"
              autoComplete="off"
              value={draft.to}
              onChange={(event) => updateDraft("to", event.target.value)}
            />
            <Select
              native
              label={t("filterState")}
              name="filter-state"
              value={draft.state}
              onChange={(event) => updateDraft("state", event.target.value)}
              options={[
                { value: "", label: t("allStates") },
                ...RECORD_STATES.map((state) => ({ value: state, label: state })),
              ]}
            />
            <Select
              native
              label={t("filterOutcome")}
              name="filter-outcome"
              value={draft.outcome}
              onChange={(event) => updateDraft("outcome", event.target.value)}
              options={[
                { value: "", label: t("allOutcomes") },
                ...OUTCOMES.map((outcome) => ({ value: outcome, label: outcome })),
              ]}
            />
            <Select
              native
              label={t("filterNoLog")}
              name="filter-no-log"
              value={draft.noLog}
              onChange={(event) =>
                updateDraft("noLog", event.target.value as RecordsFilterDraft["noLog"])
              }
              options={[
                { value: "", label: t("noLogAll") },
                { value: "true", label: t("noLogOnly") },
                { value: "false", label: t("noLogWithout") },
              ]}
            />
            <Input
              label={t("filterLogicalId")}
              placeholder={t("filterLogicalIdPlaceholder")}
              name="filter-logical-id"
              autoComplete="off"
              spellCheck={false}
              value={draft.logicalId}
              onChange={(event) => updateDraft("logicalId", event.target.value)}
            />
            <Input
              label={t("filterModel")}
              placeholder={t("filterModelPlaceholder")}
              name="filter-model"
              autoComplete="off"
              spellCheck={false}
              value={draft.model}
              onChange={(event) => updateDraft("model", event.target.value)}
            />
            <Select
              native
              label={t("filterOrder")}
              name="filter-order"
              value={draft.order}
              onChange={(event) =>
                updateDraft("order", event.target.value === "asc" ? "asc" : "desc")
              }
              options={[
                { value: "desc", label: t("orderNewest") },
                { value: "asc", label: t("orderOldest") },
              ]}
            />
            <Select
              native
              label={t("filterLimit")}
              name="filter-limit"
              value={String(draft.limit)}
              onChange={(event) => updateDraft("limit", Number(event.target.value))}
              options={FILTER_LIMIT_OPTIONS.map((limitOption) => ({
                value: String(limitOption),
                label: String(limitOption),
              }))}
            />
          </div>
          {filterError ? (
            <Notice variant="critical" icon="error">
              {t(VALIDATION_KEYS[filterError])}
            </Notice>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" loading={loading}>
              {t("applyFilters")}
            </Button>
            <Button type="button" variant="outline" onClick={handleReset} disabled={loading}>
              {t("resetFilters")}
            </Button>
          </div>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <Checkbox
            label={t("groupByLogical")}
            checked={groupByLogical}
            onChange={(event) => setGroupByLogical(event.target.checked)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-text-muted">
              {t("selectedCount", { count: selectedCount })}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={onClearSelection}
              disabled={selectedCount === 0 || loading || exporting}
            >
              {t("clearSelection")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={onExport}
              loading={exporting}
              disabled={!exportAllowed}
            >
              {t("exportSelected")}
            </Button>
          </div>
        </div>
        <p className="text-xs text-text-muted">
          {t("exportLimit", { max: EXPORT_SELECTION_LIMIT })}
        </p>

        {loading ? (
          <p role="status" className="py-8 text-center text-sm text-text-muted">
            {t("loadingRecords")}
          </p>
        ) : error ? (
          <Notice
            variant="critical"
            icon="error"
            title={denied ? t("accessDeniedTitle") : t("recordsErrorTitle")}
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
                  keyMissing: t("errorKeyMissing"),
                  encryptionFailed: t("errorEncryptionFailed"),
                  legacyPlaintext: t("errorLegacyPlaintext"),
                })}
          </Notice>
        ) : records.length === 0 ? (
          <EmptyState
            icon="inbox"
            title={filtered ? t("recordsEmptyFilteredTitle") : t("recordsEmptyTitle")}
            description={
              filtered ? t("recordsEmptyFilteredDescription") : t("recordsEmptyDescription")
            }
            actions={
              filtered ? (
                <Button variant="outline" size="sm" onClick={handleReset}>
                  {t("showAll")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            {groupByLogical ? (
              <div className="flex flex-col gap-5">
                {groups.map((group) => (
                  <section
                    key={group.logicalId}
                    className="flex flex-col gap-2"
                    aria-label={`${t("logicalRequest")} ${group.logicalId}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-medium text-text">{t("logicalRequest")}</h3>
                      <code
                        className="break-all text-xs text-text-muted"
                        translate="no"
                        title={group.logicalId}
                      >
                        {group.logicalId}
                      </code>
                      <Badge variant={group.background ? "info" : "default"} size="sm">
                        {group.background ? t("backgroundOperation") : t("clientRequest")}
                      </Badge>
                      <Badge variant="default" size="sm">
                        {t("attemptCount", { count: group.rows.length })}
                      </Badge>
                      <span className="text-2xs text-text-muted" translate="no">
                        {group.operation}
                      </span>
                    </div>
                    <AttemptTable
                      rows={group.rows}
                      selectedIds={selectedIds}
                      onToggleSelected={onToggleSelected}
                      selectedRecordId={selectedRecordId}
                      onInspect={onInspect}
                    />
                  </section>
                ))}
              </div>
            ) : (
              <AttemptTable
                rows={records}
                selectedIds={selectedIds}
                onToggleSelected={onToggleSelected}
                selectedRecordId={selectedRecordId}
                onInspect={onInspect}
              />
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <span className="text-xs text-text-muted">
                {t("paginationSummary", {
                  from: formatNumber(from, locale),
                  to: formatNumber(to, locale),
                  total: formatNumber(total, locale),
                })}
              </span>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onQueryChange({ ...query, offset: Math.max(0, offset - limit) })}
                  disabled={offset <= 0 || loading}
                >
                  {t("previousPage")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onQueryChange({ ...query, offset: offset + limit })}
                  disabled={!hasNext || loading}
                >
                  {t("nextPage")}
                </Button>
              </div>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
