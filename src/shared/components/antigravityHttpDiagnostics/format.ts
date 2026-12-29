/** Locale-aware display helpers for the diagnostics panel. */

export function formatBytes(bytes: number | null | undefined, locale = "en-US"): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  const value = Math.max(0, bytes);
  if (value < 1024) {
    return `${new Intl.NumberFormat(locale).format(value)} B`;
  }
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let scaled = value / 1024;
  let unitIndex = 0;
  while (scaled >= 1024 && unitIndex < units.length - 1) {
    scaled /= 1024;
    unitIndex += 1;
  }
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2,
  }).format(scaled);
  return `${formatted} ${units[unitIndex]}`;
}

export function formatDuration(ms: number | null | undefined, locale = "en-US"): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const value = Math.max(0, ms);
  if (value < 1000) return `${new Intl.NumberFormat(locale).format(Math.round(value))} ms`;
  if (value < 60_000) {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value / 1000)} s`;
  }
  if (value < 3_600_000) {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value / 60_000)} min`;
  }
  if (value < 86_400_000) {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value / 3_600_000)} h`;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value / 86_400_000)} d`;
}

export function formatDateTime(
  iso: string | null | undefined,
  locale: string,
  timeZone: string
): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function formatDateTimeMs(
  iso: string | null | undefined,
  locale: string,
  timeZone: string
): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      fractionalSecondDigits: 3,
      hour12: false,
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function formatNumber(value: number | null | undefined, locale = "en-US"): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat(locale).format(value);
}

/** Pretty-print JSON bodies for inspection; non-JSON payloads are shown verbatim. */
export function formatBody(body: string | null | undefined): string {
  if (body === null || body === undefined) return "";
  const trimmed = body.trim();
  if (trimmed === "") return body;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null) {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Not JSON (SSE chunk, plain text, form data) — show as stored.
  }
  return body;
}
