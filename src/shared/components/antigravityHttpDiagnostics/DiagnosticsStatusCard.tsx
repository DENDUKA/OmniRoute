"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Notice from "@/shared/components/Notice";
import { useDisplayTimeZone } from "@/shared/hooks/useDisplayTimeZone";
import { stateLabelKey } from "./labels";
import { formatBytes, formatDateTime, formatDuration, formatNumber } from "./format";
import type { DiagnosticsStatus } from "./types";

type DiagnosticsStatusCardProps = {
  status: DiagnosticsStatus;
  busyAction: string | null;
  onEnable: (durationMinutes: number) => void;
  onDisable: () => void;
  onUpdateLifetime: (durationMinutes: number) => void;
  onCleanup: () => void;
  onClearRecords: () => void;
  onRefresh: () => void;
};

function DataRow({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-text-muted">{term}</dt>
      <dd className="break-words text-sm text-text">{children}</dd>
    </div>
  );
}

export default function DiagnosticsStatusCard({
  status,
  busyAction,
  onEnable,
  onDisable,
  onUpdateLifetime,
  onCleanup,
  onClearRecords,
  onRefresh,
}: DiagnosticsStatusCardProps) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const locale = useLocale();
  const timeZone = useDisplayTimeZone();
  const [lifetime, setLifetime] = useState("60");
  const [lifetimeError, setLifetimeError] = useState<string | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const busy = busyAction !== null;

  const encryption = status.storageEncryption;
  const keyAvailable = Boolean(encryption?.keyAvailable);

  const stateBadge =
    !keyAvailable && status.enabled ? (
      <Badge variant="warning">{t("stateKeyMissing")}</Badge>
    ) : status.active ? (
      <Badge variant="success">{t("stateActive")}</Badge>
    ) : status.enabled ? (
      <Badge variant="warning">{t("stateExpired")}</Badge>
    ) : (
      <Badge variant="default">{t("stateDisabled")}</Badge>
    );

  const connectionFilter =
    status.connectionIds && status.connectionIds.length > 0
      ? status.connectionIds.join(", ")
      : t("allConnections");

  const stateEntries = Object.entries(status.usage.byState ?? {});
  const operationEntries = Object.entries(status.usage.byOperation ?? {});
  const legacyPlaintextRecords = Number.isFinite(encryption?.legacyPlaintextRecords)
    ? Math.max(0, encryption.legacyPlaintextRecords)
    : 0;

  function submitLifetime(mode: "enable" | "update") {
    const raw = lifetime.trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > 1440) {
      setLifetimeError(t("lifetimeInvalid"));
      return;
    }
    setLifetimeError(null);
    if (mode === "enable") onEnable(value);
    else onUpdateLifetime(value);
  }

  return (
    <Card
      title={t("statusCardTitle")}
      subtitle={t("statusCardSubtitle")}
      action={
        <Button
          variant="outline"
          size="sm"
          onClick={onRefresh}
          loading={busyAction === "refresh"}
          disabled={busy}
        >
          {t("refresh")}
        </Button>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-2">
          {stateBadge}
          <span className="text-sm text-text-muted">
            {t("updatedAt")}: {formatDateTime(status.updatedAt, locale, timeZone)}
          </span>
        </div>

        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
          <DataRow term={t("enabledAt")}>
            {formatDateTime(status.enabledAt, locale, timeZone)}
          </DataRow>
          <DataRow term={t("expiresAt")}>
            {formatDateTime(status.expiresAt, locale, timeZone)}
          </DataRow>
          <DataRow term={t("connectionFilter")}>{connectionFilter}</DataRow>
        </dl>

        {status.counters.droppedWrites > 0 ? (
          <Notice
            variant="warning"
            icon="warning"
            title={t("writeFailuresWarningTitle", { count: status.counters.droppedWrites })}
          >
            {t("writeFailuresWarningDescription")}
          </Notice>
        ) : null}
        {status.counters.evictedRecords > 0 ? (
          <Notice
            variant="warning"
            icon="warning"
            title={t("evictionsWarningTitle", { count: status.counters.evictedRecords })}
          >
            {t("evictionsWarningDescription")}
          </Notice>
        ) : null}
        {!keyAvailable ? (
          <Notice variant="critical" icon="error" title={t("storageEncryptionKeyMissingTitle")}>
            {t("storageEncryptionKeyMissingDescription")}
          </Notice>
        ) : null}
        {legacyPlaintextRecords > 0 ? (
          <Notice
            variant="warning"
            icon="warning"
            title={t("storageEncryptionLegacyWarningTitle", { count: legacyPlaintextRecords })}
          >
            {t("storageEncryptionLegacyWarningDescription")}
          </Notice>
        ) : null}

        <section className="flex flex-col gap-2" aria-label={t("statusLimits")}>
          <h3 className="text-sm font-medium text-text">{t("statusLimits")}</h3>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
            <DataRow term={t("limitMaxRecord")}>
              {formatBytes(status.limits.maxRecordBytes, locale)}
            </DataRow>
            <DataRow term={t("limitMaxTotal")}>
              {formatBytes(status.limits.maxTotalBytes, locale)}
            </DataRow>
            <DataRow term={t("limitMaxRecords")}>
              {formatNumber(status.limits.maxRecords, locale)}
            </DataRow>
            <DataRow term={t("limitRetention")}>
              {formatDuration(status.limits.retentionMs, locale)}
            </DataRow>
            <DataRow term={t("limitMaxFragments")}>
              {formatNumber(status.limits.maxStreamFragments, locale)}
            </DataRow>
          </dl>
        </section>

        <section className="flex flex-col gap-2" aria-label={t("storageEncryptionTitle")}>
          <h3 className="text-sm font-medium text-text">{t("storageEncryptionTitle")}</h3>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
            <DataRow term={t("storageEncryptionAlgorithm")}>
              <span translate="no">{encryption?.algorithm || "—"}</span>
            </DataRow>
            <DataRow term={t("storageEncryptionKey")}>
              {keyAvailable ? (
                <Badge variant="success" size="sm">
                  {t("storageEncryptionKeyAvailable")}
                </Badge>
              ) : (
                <Badge variant="error" size="sm">
                  {t("storageEncryptionKeyMissing")}
                </Badge>
              )}
            </DataRow>
            <DataRow term={t("storageEncryptionLegacyRecords")}>
              {formatNumber(legacyPlaintextRecords, locale)}
            </DataRow>
          </dl>
        </section>

        <section className="flex flex-col gap-2" aria-label={t("usageTitle")}>
          <h3 className="text-sm font-medium text-text">{t("usageTitle")}</h3>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
            <DataRow term={t("usageRecords")}>
              {formatNumber(status.usage.recordCount, locale)}
            </DataRow>
            <DataRow term={t("usageTotalBytes")}>
              {formatBytes(status.usage.totalBytes, locale)}
            </DataRow>
            <DataRow term={t("usageInProgress")}>
              {formatNumber(status.usage.inProgressCount, locale)}
            </DataRow>
            <DataRow term={t("usageOldest")}>
              {formatDateTime(status.usage.oldestStartedAt, locale, timeZone)}
            </DataRow>
            <DataRow term={t("usageNewest")}>
              {formatDateTime(status.usage.newestStartedAt, locale, timeZone)}
            </DataRow>
          </dl>
          <div className="flex flex-col gap-1 text-xs text-text-muted">
            <span className="font-medium text-text">{t("usageByState")}</span>
            {stateEntries.length === 0 ? (
              <span>{t("none")}</span>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {stateEntries.map(([state, count]) => {
                  const key = stateLabelKey(state);
                  return (
                    <li key={state}>
                      <Badge variant="default" size="sm">
                        {key ? t(key) : state}: {formatNumber(count, locale)}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            )}
            <span className="font-medium text-text">{t("usageByOperation")}</span>
            {operationEntries.length === 0 ? (
              <span>{t("none")}</span>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {operationEntries.map(([operation, count]) => (
                  <li key={operation}>
                    <Badge variant="default" size="sm">
                      <span translate="no">{operation}</span>: {formatNumber(count, locale)}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="flex flex-col gap-2" aria-label={t("countersTitle")}>
          <h3 className="text-sm font-medium text-text">{t("countersTitle")}</h3>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
            <DataRow term={t("counterEvicted")}>
              {formatNumber(status.counters.evictedRecords, locale)}
            </DataRow>
            <DataRow term={t("counterDropped")}>
              {formatNumber(status.counters.droppedWrites, locale)}
            </DataRow>
            <DataRow term={t("counterLastCleanup")}>
              {formatDateTime(status.counters.lastCleanupAt, locale, timeZone)}
            </DataRow>
          </dl>
        </section>

        <div className="flex flex-col gap-3 border-t border-border pt-4">
          <div className="flex flex-wrap items-start gap-3">
            <Input
              label={t("lifetimeLabel")}
              hint={t("lifetimeHint")}
              error={lifetimeError ?? undefined}
              type="number"
              min={1}
              max={1440}
              step={1}
              name="diagnostics-lifetime-minutes"
              autoComplete="off"
              value={lifetime}
              onChange={(event) => setLifetime(event.target.value)}
              disabled={busy}
              className="w-full sm:w-60"
            />
            <div className="flex flex-wrap gap-2 pt-1 sm:pt-6">
              {!status.active ? (
                <Button
                  variant="primary"
                  onClick={() => submitLifetime("enable")}
                  loading={busyAction === "enable"}
                  disabled={busy || !keyAvailable}
                >
                  {t("enable")}
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  onClick={() => submitLifetime("update")}
                  loading={busyAction === "lifetime"}
                  disabled={busy}
                >
                  {t("updateLifetime")}
                </Button>
              )}
              {status.enabled ? (
                <Button
                  variant="outline"
                  onClick={onDisable}
                  loading={busyAction === "disable"}
                  disabled={busy}
                >
                  {t("disable")}
                </Button>
              ) : null}
            </div>
          </div>
          {!keyAvailable ? (
            <p className="text-xs text-text-muted">{t("enableBlockedKeyMissing")}</p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              onClick={onCleanup}
              loading={busyAction === "cleanup"}
              disabled={busy}
            >
              {t("cleanup")}
            </Button>
            {!confirmingClear ? (
              <Button
                variant="danger"
                onClick={() => setConfirmingClear(true)}
                disabled={busy || status.usage.recordCount === 0}
              >
                {t("clearRecords")}
              </Button>
            ) : (
              <>
                <Button
                  variant="danger"
                  onClick={() => {
                    setConfirmingClear(false);
                    onClearRecords();
                  }}
                  loading={busyAction === "clear"}
                  disabled={busy}
                >
                  {t("confirmClearRecords", { count: status.usage.recordCount })}
                </Button>
                <Button variant="ghost" onClick={() => setConfirmingClear(false)} disabled={busy}>
                  {t("cancel")}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
