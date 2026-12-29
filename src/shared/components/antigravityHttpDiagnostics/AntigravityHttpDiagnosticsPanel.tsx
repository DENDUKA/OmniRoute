"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Notice from "@/shared/components/Notice";
import {
  clearAntigravityHttpDiagnosticsRecords,
  cleanupAntigravityHttpDiagnostics,
  disableAntigravityHttpDiagnostics,
  downloadExportFile,
  enableAntigravityHttpDiagnostics,
  exportAntigravityHttpDiagnostics,
  fetchDiagnosticsRecord,
  fetchDiagnosticsRecords,
  fetchDiagnosticsStatus,
  isAbortError,
  isAccessDenied,
  toApiError,
  updateAntigravityHttpDiagnosticsConfig,
  type DiagnosticsApiError,
} from "./api";
import AttemptDetailCard from "./AttemptDetailCard";
import AttemptsPanel from "./AttemptsPanel";
import DiagnosticsSettingsForm from "./DiagnosticsSettingsForm";
import DiagnosticsStatusCard from "./DiagnosticsStatusCard";
import { describeApiError } from "./errors";
import { formatNumber } from "./format";
import { DEFAULT_QUERY, EXPORT_SELECTION_LIMIT, type DiagnosticsQuery } from "./query";
import type {
  DiagnosticsAttemptDetail,
  DiagnosticsAttemptSummary,
  DiagnosticsConfigPatch,
  DiagnosticsListMeta,
  DiagnosticsStatus,
} from "./types";

export default function AntigravityHttpDiagnosticsPanel() {
  const t = useTranslations("antigravityHttpDiagnostics");
  const locale = useLocale();

  const [status, setStatus] = useState<DiagnosticsStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<DiagnosticsApiError | null>(null);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<DiagnosticsApiError | null>(null);

  const [query, setQuery] = useState<DiagnosticsQuery>(() => ({ ...DEFAULT_QUERY }));
  const [records, setRecords] = useState<DiagnosticsAttemptSummary[]>([]);
  const [meta, setMeta] = useState<DiagnosticsListMeta | null>(null);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsError, setRecordsError] = useState<DiagnosticsApiError | null>(null);
  const [recordsReloadToken, setRecordsReloadToken] = useState(0);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DiagnosticsAttemptDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<DiagnosticsApiError | null>(null);
  const [detailReloadToken, setDetailReloadToken] = useState(0);

  const [exporting, setExporting] = useState(false);

  const active = Boolean(status?.active);
  const keyAvailable = Boolean(status?.storageEncryption?.keyAvailable);
  const contentReadable = active && keyAvailable;

  const clearSensitiveState = useCallback(() => {
    setRecords([]);
    setMeta(null);
    setRecordsError(null);
    setRecordsLoading(false);
    setSelectedIds(new Set());
    setSelectedRecordId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setExporting(false);
  }, []);

  // Initial status load. State is only updated from the async callbacks.
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    fetchDiagnosticsStatus(controller.signal)
      .then((next) => {
        if (cancelled) return;
        setStatus(next);
        setStatusLoading(false);
        if (next.active && next.storageEncryption.keyAvailable) {
          setRecordsLoading(true);
        } else {
          clearSensitiveState();
        }
      })
      .catch((error) => {
        if (cancelled || isAbortError(error)) return;
        setStatusError(toApiError(error));
        setStatusLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [clearSensitiveState]);

  // Load the physical attempts only while diagnostic mode is active and the
  // storage encryption key is available. Otherwise no content is requested.
  useEffect(() => {
    if (!contentReadable) return;
    const controller = new AbortController();
    let cancelled = false;
    fetchDiagnosticsRecords(query, controller.signal)
      .then((result) => {
        if (cancelled) return;
        setRecordsError(null);
        setRecords(result.records);
        setMeta(result.meta);
        setSelectedIds((previous) => {
          if (previous.size === 0) return previous;
          const visible = new Set(result.records.map((record) => record.id));
          const next = new Set(Array.from(previous).filter((id) => visible.has(id)));
          return next.size === previous.size ? previous : next;
        });
      })
      .catch((error) => {
        if (cancelled || isAbortError(error)) return;
        // Fail closed: clear every piece of content that might still be on screen.
        setRecordsError(toApiError(error));
        setRecords([]);
        setMeta(null);
        setSelectedIds(new Set());
        setSelectedRecordId(null);
        setDetail(null);
        setDetailError(null);
      })
      .finally(() => {
        if (!cancelled) setRecordsLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [contentReadable, query, recordsReloadToken]);

  useEffect(() => {
    if (!contentReadable || !selectedRecordId) return;
    const controller = new AbortController();
    let cancelled = false;
    fetchDiagnosticsRecord(selectedRecordId, controller.signal)
      .then((record) => {
        if (cancelled) return;
        setDetail(record);
      })
      .catch((error) => {
        if (cancelled || isAbortError(error)) return;
        setDetail(null);
        setDetailError(toApiError(error));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [contentReadable, selectedRecordId, detailReloadToken]);

  function applyStatusUpdate(next: DiagnosticsStatus, reloadRecords: boolean) {
    setStatus(next);
    if (!next.active || !next.storageEncryption.keyAvailable) {
      clearSensitiveState();
      return;
    }
    if (reloadRecords) {
      setRecordsError(null);
      setRecordsLoading(true);
      setRecordsReloadToken((value) => value + 1);
      setDetailReloadToken((value) => value + 1);
    }
  }

  async function runAction(name: string, action: () => Promise<void>, successNotice?: string) {
    setBusyAction(name);
    setActionError(null);
    setNotice(null);
    try {
      await action();
      if (successNotice) setNotice(successNotice);
    } catch (error) {
      setActionError(toApiError(error));
    } finally {
      setBusyAction(null);
    }
  }

  function handleReloadStatus() {
    setStatusLoading(true);
    setStatusError(null);
    setActionError(null);
    setNotice(null);
    fetchDiagnosticsStatus()
      .then((next) => {
        setStatus(next);
        setStatusLoading(false);
        if (next.active && next.storageEncryption.keyAvailable) {
          setRecordsError(null);
          setRecordsLoading(true);
          setRecordsReloadToken((value) => value + 1);
          setDetailReloadToken((value) => value + 1);
        } else {
          clearSensitiveState();
        }
      })
      .catch((error) => {
        if (isAbortError(error)) return;
        setStatusError(toApiError(error));
        setStatusLoading(false);
      });
  }

  function handleEnable(durationMinutes: number) {
    void runAction(
      "enable",
      async () => {
        const next = await enableAntigravityHttpDiagnostics(durationMinutes);
        applyStatusUpdate(next, true);
      },
      t("enabledDone")
    );
  }

  function handleUpdateLifetime(durationMinutes: number) {
    void runAction(
      "lifetime",
      async () => {
        const next = await updateAntigravityHttpDiagnosticsConfig({ durationMinutes });
        setStatus(next);
        if (!next.active || !next.storageEncryption.keyAvailable) clearSensitiveState();
      },
      t("lifetimeUpdated")
    );
  }

  function handleDisable() {
    void runAction(
      "disable",
      async () => {
        const next = await disableAntigravityHttpDiagnostics();
        applyStatusUpdate(next, false);
      },
      t("disabledDone")
    );
  }

  function handleCleanup() {
    void runAction("cleanup", async () => {
      const result = await cleanupAntigravityHttpDiagnostics();
      applyStatusUpdate(result.status, true);
      setNotice(
        t("cleanupDone", {
          deleted: result.deleted,
          markedIncomplete: result.markedIncomplete,
        })
      );
    });
  }

  function handleClearRecords() {
    void runAction("clear", async () => {
      const result = await clearAntigravityHttpDiagnosticsRecords();
      setStatus(result.status);
      clearSensitiveState();
      setNotice(t("clearDone", { deleted: result.deleted }));
    });
  }

  function handleSaveSettings(patch: DiagnosticsConfigPatch) {
    void runAction(
      "settings",
      async () => {
        const next = await updateAntigravityHttpDiagnosticsConfig(patch);
        setStatus(next);
        if (!next.active || !next.storageEncryption.keyAvailable) clearSensitiveState();
      },
      t("settingsSaved")
    );
  }

  function handleRefresh() {
    void runAction("refresh", async () => {
      const next = await fetchDiagnosticsStatus();
      applyStatusUpdate(next, true);
    });
  }

  function handleQueryChange(next: DiagnosticsQuery) {
    setRecordsError(null);
    setRecordsLoading(true);
    setSelectedIds(new Set());
    setSelectedRecordId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setQuery(next);
  }

  function handleRetryRecords() {
    setRecordsError(null);
    setRecordsLoading(true);
    setRecordsReloadToken((value) => value + 1);
  }

  function handleDetailRetry() {
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    setDetailReloadToken((value) => value + 1);
  }

  function handleToggleSelected(id: string) {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleInspect(id: string) {
    if (id === selectedRecordId) return;
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    setSelectedRecordId(id);
  }

  async function handleExport() {
    const ids = Array.from(selectedIds);
    if (ids.length === 0 || ids.length > EXPORT_SELECTION_LIMIT) return;
    setExporting(true);
    setActionError(null);
    setNotice(null);
    try {
      const file = await exportAntigravityHttpDiagnostics(ids);
      downloadExportFile(file);
      setNotice(t("exportDone", { count: ids.length }));
    } catch (error) {
      setActionError(toApiError(error));
    } finally {
      setExporting(false);
    }
  }

  const errorLabels = {
    network: t("networkError"),
    invalidResponse: t("invalidResponse"),
    fallback: t("apiErrorFallback"),
    keyMissing: t("errorKeyMissing"),
    encryptionFailed: t("errorEncryptionFailed"),
    legacyPlaintext: t("errorLegacyPlaintext"),
  };

  const statusErrorDenied = statusError ? isAccessDenied(statusError) : false;
  const actionErrorDenied = actionError ? isAccessDenied(actionError) : false;

  return (
    <div className="flex flex-col gap-6">
      <Notice variant="info" icon="info" title={t("infoTitle")}>
        {t("infoDescription")}
      </Notice>
      {active && keyAvailable ? (
        <Notice variant="warning" icon="warning" title={t("unmaskedWarningTitle")}>
          {t("unmaskedWarning")}
        </Notice>
      ) : null}

      {notice ? (
        <Notice variant="success" icon="check_circle">
          {notice}
        </Notice>
      ) : null}
      {actionError ? (
        <Notice
          variant="critical"
          icon="error"
          title={actionErrorDenied ? t("accessDeniedTitle") : t("actionErrorTitle")}
        >
          {actionErrorDenied
            ? t("accessDeniedDescription")
            : describeApiError(actionError, errorLabels)}
        </Notice>
      ) : null}

      {!status && statusLoading ? (
        <Card>
          <p role="status" className="py-6 text-center text-sm text-text-muted">
            {t("loadingStatus")}
          </p>
        </Card>
      ) : null}

      {!status && statusError ? (
        <Card>
          {statusErrorDenied ? (
            <Notice variant="critical" icon="error" title={t("accessDeniedTitle")}>
              {t("accessDeniedDescription")}
            </Notice>
          ) : (
            <Notice
              variant="critical"
              icon="error"
              title={t("statusErrorTitle")}
              actions={
                <Button variant="outline" size="sm" onClick={handleReloadStatus}>
                  {t("retry")}
                </Button>
              }
            >
              {describeApiError(statusError, errorLabels)}
            </Notice>
          )}
        </Card>
      ) : null}

      {status ? (
        <>
          {statusError ? (
            <Notice
              variant="warning"
              icon="warning"
              title={t("statusErrorTitle")}
              actions={
                <Button variant="outline" size="sm" onClick={handleReloadStatus}>
                  {t("retry")}
                </Button>
              }
            >
              {describeApiError(statusError, errorLabels)}
            </Notice>
          ) : null}

          <DiagnosticsStatusCard
            status={status}
            busyAction={busyAction}
            onEnable={handleEnable}
            onDisable={handleDisable}
            onUpdateLifetime={handleUpdateLifetime}
            onCleanup={handleCleanup}
            onClearRecords={handleClearRecords}
            onRefresh={handleRefresh}
          />

          <DiagnosticsSettingsForm
            key={JSON.stringify([status.updatedAt, status.connectionIds, status.limits])}
            status={status}
            busy={busyAction !== null}
            saving={busyAction === "settings"}
            onSave={handleSaveSettings}
          />

          {status.active ? (
            keyAvailable ? (
              <>
                <AttemptsPanel
                  status={status}
                  records={records}
                  meta={meta}
                  loading={recordsLoading}
                  error={recordsError}
                  query={query}
                  onQueryChange={handleQueryChange}
                  selectedIds={selectedIds}
                  onToggleSelected={handleToggleSelected}
                  onClearSelection={() => setSelectedIds(new Set())}
                  selectedRecordId={selectedRecordId}
                  onInspect={handleInspect}
                  onExport={() => void handleExport()}
                  exporting={exporting}
                  onRetry={handleRetryRecords}
                />
                <AttemptDetailCard
                  selectedRecordId={selectedRecordId}
                  detail={detail}
                  loading={detailLoading}
                  error={detailError}
                  onRetry={handleDetailRetry}
                />
              </>
            ) : (
              <Card title={t("recordsCardTitle")} subtitle={t("recordsCardSubtitle")}>
                <Notice variant="critical" icon="lock" title={t("recordsLockedKeyMissingTitle")}>
                  {t("recordsLockedKeyMissingDescription")}
                </Notice>
              </Card>
            )
          ) : (
            <Card title={t("recordsCardTitle")} subtitle={t("recordsCardSubtitle")}>
              <Notice variant="info" icon="lock" title={t("recordsLockedTitle")}>
                {t("recordsLockedDescription", {
                  count: formatNumber(status.usage.recordCount, locale),
                })}
              </Notice>
            </Card>
          )}
        </>
      ) : null}
    </div>
  );
}
