"use client";

import { useTranslations } from "next-intl";
import Badge from "@/shared/components/Badge";
import {
  observationLabelKey,
  outcomeLabelKey,
  requestBodyCaptureBadgeKey,
  requestBodyEncodingBadgeKey,
  requestBodyStatusLabelKey,
  stateLabelKey,
  transportLabelKey,
} from "./labels";

const STATE_VARIANTS: Record<string, "success" | "warning" | "info" | "default"> = {
  complete: "success",
  truncated: "warning",
  skipped: "default",
  incomplete: "warning",
  in_progress: "info",
};

const OUTCOME_VARIANTS: Record<string, "success" | "warning" | "error" | "info" | "default"> = {
  success: "success",
  http_error: "error",
  transport_error: "error",
  timeout: "warning",
  cancelled: "default",
  incomplete: "warning",
  in_progress: "info",
};

export function StateBadge({ state }: { state: string }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const key = stateLabelKey(state);
  return (
    <Badge variant={STATE_VARIANTS[state] ?? "default"} size="sm">
      {key ? t(key) : state}
    </Badge>
  );
}

export function OutcomeBadge({ outcome }: { outcome: string }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const key = outcomeLabelKey(outcome);
  return (
    <Badge variant={OUTCOME_VARIANTS[outcome] ?? "default"} size="sm">
      {key ? t(key) : outcome}
    </Badge>
  );
}

export function ObservationBadge({ point }: { point: string }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const key = observationLabelKey(point);
  return (
    <Badge variant="default" size="sm">
      {key ? t(key) : point}
    </Badge>
  );
}

export function TransportBadge({ transport }: { transport: string }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const key = transportLabelKey(transport);
  return (
    <Badge variant="info" size="sm">
      {key ? t(key) : transport}
    </Badge>
  );
}

const REQUEST_BODY_STATUS_VARIANTS: Record<string, "success" | "warning" | "info" | "default"> = {
  captured: "success",
  truncated: "warning",
  unavailable: "warning",
  incomplete: "warning",
  pending: "info",
  skipped: "info",
  not_present: "default",
};

export function RequestBodyStatusBadge({ status }: { status: string }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  const key = requestBodyStatusLabelKey(status);
  return (
    <Badge variant={REQUEST_BODY_STATUS_VARIANTS[status] ?? "default"} size="sm">
      {key ? t(key) : status}
    </Badge>
  );
}

export function RequestBodyEncodingBadge({ encoding }: { encoding: string | null | undefined }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  if (!encoding) return null;
  const key = requestBodyEncodingBadgeKey(encoding);
  return (
    <Badge variant={encoding === "base64" ? "info" : "default"} size="sm">
      {key ? t(key) : encoding}
    </Badge>
  );
}

export function RequestBodyCaptureBadge({ capture }: { capture: string | null | undefined }) {
  const t = useTranslations("antigravityHttpDiagnostics");
  if (!capture) return null;
  const key = requestBodyCaptureBadgeKey(capture);
  return (
    <Badge variant={capture === "exact" ? "default" : "warning"} size="sm">
      {key ? t(key) : capture}
    </Badge>
  );
}
