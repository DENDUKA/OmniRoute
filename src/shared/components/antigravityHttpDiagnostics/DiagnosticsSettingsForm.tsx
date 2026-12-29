"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import Notice from "@/shared/components/Notice";
import type { DiagnosticsConfigPatch, DiagnosticsStatus } from "./types";

type DiagnosticsSettingsFormProps = {
  status: DiagnosticsStatus;
  busy: boolean;
  saving: boolean;
  onSave: (patch: DiagnosticsConfigPatch) => void;
};

type FormState = {
  connectionIds: string;
  retentionMinutes: string;
  maxRecordKib: string;
  maxTotalKib: string;
  maxRecords: string;
  maxStreamFragments: string;
};

function formFromStatus(status: DiagnosticsStatus): FormState {
  return {
    connectionIds: status.connectionIds?.join(", ") ?? "",
    retentionMinutes: String(status.limits.retentionMs / 60_000),
    maxRecordKib: String(status.limits.maxRecordBytes / 1024),
    maxTotalKib: String(status.limits.maxTotalBytes / 1024),
    maxRecords: String(status.limits.maxRecords),
    maxStreamFragments: String(status.limits.maxStreamFragments),
  };
}

function parseNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export default function DiagnosticsSettingsForm({
  status,
  busy,
  saving,
  onSave,
}: DiagnosticsSettingsFormProps) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const [form, setForm] = useState<FormState>(() => formFromStatus(status));
  const [error, setError] = useState<string | null>(null);

  function updateField(field: keyof FormState, value: string) {
    setForm((prev) => ({ ...prev, [field]: value }));
    setError(null);
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    const ids = form.connectionIds
      .split(/[,\n]+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (ids.length > 100 || ids.some((id) => id.length > 200)) {
      setError(t("settingsValidationConnectionIds"));
      return;
    }

    const retentionMinutes = parseNumber(form.retentionMinutes);
    const retentionMs = retentionMinutes === null ? null : Math.round(retentionMinutes * 60_000);
    if (
      retentionMs === null ||
      !Number.isSafeInteger(retentionMs) ||
      retentionMs < 60_000 ||
      retentionMs > 2_592_000_000
    ) {
      setError(t("settingsValidationRetention"));
      return;
    }

    const maxRecordKib = parseNumber(form.maxRecordKib);
    const maxRecordBytes = maxRecordKib === null ? null : Math.round(maxRecordKib * 1024);
    if (
      maxRecordBytes === null ||
      !Number.isSafeInteger(maxRecordBytes) ||
      maxRecordBytes < 1_024 ||
      maxRecordBytes > 8_388_608
    ) {
      setError(t("settingsValidationMaxRecord"));
      return;
    }

    const maxTotalKib = parseNumber(form.maxTotalKib);
    const maxTotalBytes = maxTotalKib === null ? null : Math.round(maxTotalKib * 1024);
    if (
      maxTotalBytes === null ||
      !Number.isSafeInteger(maxTotalBytes) ||
      maxTotalBytes < 1_024 ||
      maxTotalBytes > 536_870_912
    ) {
      setError(t("settingsValidationMaxTotal"));
      return;
    }

    const maxRecords = parseNumber(form.maxRecords);
    if (
      maxRecords === null ||
      !Number.isInteger(maxRecords) ||
      maxRecords < 1 ||
      maxRecords > 100_000
    ) {
      setError(t("settingsValidationMaxRecords"));
      return;
    }

    const maxStreamFragments = parseNumber(form.maxStreamFragments);
    if (
      maxStreamFragments === null ||
      !Number.isInteger(maxStreamFragments) ||
      maxStreamFragments < 1 ||
      maxStreamFragments > 10_000
    ) {
      setError(t("settingsValidationMaxFragments"));
      return;
    }

    setError(null);
    onSave({
      connectionIds: ids.length > 0 ? ids : null,
      retentionMs,
      maxRecordBytes,
      maxTotalBytes,
      maxRecords,
      maxStreamFragments,
    });
  }

  return (
    <Card title={t("settingsCardTitle")} subtitle={t("settingsCardSubtitle")}>
      <form className="flex flex-col gap-4" onSubmit={handleSubmit} noValidate>
        {error ? (
          <Notice variant="critical" icon="error">
            {t("settingsInvalid", { message: error })}
          </Notice>
        ) : null}
        <Input
          label={t("fieldConnectionIds")}
          placeholder={t("fieldConnectionIdsPlaceholder")}
          hint={t("fieldConnectionIdsHint")}
          name="diagnostics-connection-ids"
          autoComplete="off"
          spellCheck={false}
          value={form.connectionIds}
          onChange={(event) => updateField("connectionIds", event.target.value)}
          disabled={busy}
          className="w-full"
        />
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <Input
            label={t("fieldRetention")}
            type="number"
            min={1}
            max={43200}
            step="any"
            name="diagnostics-retention-minutes"
            autoComplete="off"
            value={form.retentionMinutes}
            onChange={(event) => updateField("retentionMinutes", event.target.value)}
            disabled={busy}
          />
          <Input
            label={t("fieldMaxRecordKib")}
            type="number"
            min={1}
            max={8192}
            step="any"
            name="diagnostics-max-record-kib"
            autoComplete="off"
            value={form.maxRecordKib}
            onChange={(event) => updateField("maxRecordKib", event.target.value)}
            disabled={busy}
          />
          <Input
            label={t("fieldMaxTotalKib")}
            type="number"
            min={1}
            max={524288}
            step="any"
            name="diagnostics-max-total-kib"
            autoComplete="off"
            value={form.maxTotalKib}
            onChange={(event) => updateField("maxTotalKib", event.target.value)}
            disabled={busy}
          />
          <Input
            label={t("fieldMaxRecords")}
            type="number"
            min={1}
            max={100000}
            step={1}
            name="diagnostics-max-records"
            autoComplete="off"
            value={form.maxRecords}
            onChange={(event) => updateField("maxRecords", event.target.value)}
            disabled={busy}
          />
          <Input
            label={t("fieldMaxStreamFragments")}
            type="number"
            min={1}
            max={10000}
            step={1}
            name="diagnostics-max-stream-fragments"
            autoComplete="off"
            value={form.maxStreamFragments}
            onChange={(event) => updateField("maxStreamFragments", event.target.value)}
            disabled={busy}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loading={saving} disabled={busy}>
            {t("saveSettings")}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setForm(formFromStatus(status));
              setError(null);
            }}
            disabled={busy}
          >
            {t("resetSettings")}
          </Button>
        </div>
      </form>
    </Card>
  );
}
