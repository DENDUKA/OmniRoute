/**
 * Dedicated SQLite storage for the Antigravity HTTP diagnostics journal.
 *
 * The journal intentionally lives OUTSIDE `storage.sqlite`: the regular
 * database backup copies `storage.sqlite` as a whole, and diagnostic payloads
 * must never be duplicated into those backups. This file is the only copy of
 * the journal; no backup of it is created by the application.
 *
 * The database uses WAL for concurrent readers, `secure_delete=ON` so deleted
 * content is scrubbed from free pages, and TRUNCATE checkpoints on cleanup so
 * expired content does not linger in the WAL sidecar.
 */
import fs from "node:fs";
import path from "node:path";
import { resolveWritableDataDir } from "../dataPaths";
import { tryOpenSync } from "./adapters/driverFactory";
import type { SqliteAdapter } from "./adapters/types";
import { chmodQuiet, DB_SECRET_DIR_MODE, hardenDbFilePermissions } from "./filePermissions";
import { registerDbStateResetter } from "./stateReset";
import { decrypt, encrypt, isEncryptionEnabled, looksEncrypted } from "./encryption";

export const ANTIGRAVITY_HTTP_DIAGNOSTICS_STORAGE_FILENAME = "antigravity-http-diagnostics.sqlite";

export const ANTIGRAVITY_HTTP_DIAGNOSTICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS antigravity_http_diagnostics_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    enabled_at INTEGER,
    disabled_at INTEGER,
    expires_at INTEGER,
    connection_filter_json TEXT,
    max_record_bytes INTEGER NOT NULL DEFAULT 1048576,
    max_total_bytes INTEGER NOT NULL DEFAULT 52428800,
    max_records INTEGER NOT NULL DEFAULT 2000,
    retention_ms INTEGER NOT NULL DEFAULT 86400000,
    max_stream_fragments INTEGER NOT NULL DEFAULT 500,
    updated_at INTEGER NOT NULL DEFAULT 0,
    evicted_count INTEGER NOT NULL DEFAULT 0,
    dropped_write_count INTEGER NOT NULL DEFAULT 0,
    last_cleanup_at INTEGER
  );

  INSERT OR IGNORE INTO antigravity_http_diagnostics_config (
    id, enabled, max_record_bytes, max_total_bytes, max_records, retention_ms,
    max_stream_fragments, updated_at
  ) VALUES (1, 0, 1048576, 52428800, 2000, 86400000, 500, 0);

  CREATE TABLE IF NOT EXISTS antigravity_http_diagnostics_records (
    id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL UNIQUE,
    logical_id TEXT NOT NULL,
    attempt_number INTEGER NOT NULL,
    operation TEXT NOT NULL,
    provider TEXT NOT NULL,
    connection_id TEXT,
    model TEXT,
    background INTEGER NOT NULL DEFAULT 0,
    retry_reason TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    duration_ms INTEGER,
    method TEXT,
    url TEXT,
    request_headers_json TEXT,
    request_body TEXT,
    request_bytes INTEGER,
    request_truncated INTEGER NOT NULL DEFAULT 0,
    request_body_status TEXT NOT NULL DEFAULT 'unavailable',
    request_body_reason TEXT,
    request_body_encoding TEXT,
    request_body_capture TEXT,
    status INTEGER,
    response_headers_json TEXT,
    response_body TEXT,
    response_fragments_json TEXT,
    response_bytes INTEGER,
    response_truncated INTEGER NOT NULL DEFAULT 0,
    streaming INTEGER NOT NULL DEFAULT 0,
    error_json TEXT,
    state TEXT NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'in_progress',
    observation_point TEXT NOT NULL,
    transport TEXT NOT NULL,
    no_log INTEGER NOT NULL DEFAULT 0,
    record_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_ag_http_diag_started_at
    ON antigravity_http_diagnostics_records(started_at DESC);

  CREATE INDEX IF NOT EXISTS idx_ag_http_diag_logical
    ON antigravity_http_diagnostics_records(logical_id, attempt_number);

  CREATE INDEX IF NOT EXISTS idx_ag_http_diag_operation
    ON antigravity_http_diagnostics_records(operation);

  CREATE INDEX IF NOT EXISTS idx_ag_http_diag_connection
    ON antigravity_http_diagnostics_records(connection_id);

  CREATE INDEX IF NOT EXISTS idx_ag_http_diag_state
    ON antigravity_http_diagnostics_records(state);
`;

/**
 * Content fields that may contain bearer tokens, refresh tokens, prompts,
 * cookies or response bodies. Every non-null value in these columns is stored
 * as an `enc:v1:` AES-256-GCM envelope under STORAGE_ENCRYPTION_KEY, so the
 * diagnostics SQLite file, its WAL and any file copy only ever see ciphertext.
 */
export const SENSITIVE_CONTENT_COLUMNS = [
  "url",
  "request_headers_json",
  "request_body",
  "response_headers_json",
  "response_body",
  "response_fragments_json",
  "error_json",
] as const;
export type SensitiveContentColumn = (typeof SENSITIVE_CONTENT_COLUMNS)[number];
export type EncryptedContentValues = Record<SensitiveContentColumn, string | null>;

const DIAGNOSTIC_CONTENT_ENVELOPE_VERSION = 1;
const DIAGNOSTIC_ENCRYPTION_PROBE = "omniroute-antigravity-diagnostics-encryption-probe";

export type AntigravityHttpDiagnosticsContentErrorCode =
  "storage_encryption_key_missing" | "storage_encryption_failed" | "legacy_plaintext";

const CONTENT_ERROR_MESSAGES: Record<AntigravityHttpDiagnosticsContentErrorCode, string> = {
  storage_encryption_key_missing:
    "Antigravity HTTP diagnostics content cannot be decrypted: STORAGE_ENCRYPTION_KEY is not configured.",
  storage_encryption_failed:
    "Antigravity HTTP diagnostics content cannot be decrypted with the configured STORAGE_ENCRYPTION_KEY.",
  legacy_plaintext:
    "Antigravity HTTP diagnostics content is stored without encryption and cannot be served.",
};

/** Enabling or persisting diagnostics without the storage encryption key is refused. */
export class AntigravityHttpDiagnosticsEncryptionRequiredError extends Error {
  readonly code = "storage_encryption_key_missing" as const;

  constructor(
    message = "Antigravity HTTP diagnostics require STORAGE_ENCRYPTION_KEY; plaintext diagnostic storage is not allowed."
  ) {
    super(message);
    this.name = "AntigravityHttpDiagnosticsEncryptionRequiredError";
  }
}

/** A stored row cannot be decrypted with the configured key; ciphertext is never returned as content. */
export class AntigravityHttpDiagnosticsContentUnavailableError extends Error {
  readonly code: AntigravityHttpDiagnosticsContentErrorCode;

  constructor(code: AntigravityHttpDiagnosticsContentErrorCode) {
    super(CONTENT_ERROR_MESSAGES[code]);
    this.name = "AntigravityHttpDiagnosticsContentUnavailableError";
    this.code = code;
  }
}

export function diagnosticsEncryptionAvailable(): boolean {
  if (!isEncryptionEnabled()) return false;
  try {
    // encrypt() falls back to plaintext when no key can be derived. Probe the
    // actual result instead of trusting only an env string: the storage mode is
    // usable only when the project's field cipher really produces an envelope.
    const probe = encrypt(DIAGNOSTIC_ENCRYPTION_PROBE);
    return typeof probe === "string" && looksEncrypted(probe);
  } catch {
    return false;
  }
}

export function assertDiagnosticsEncryptionAvailable(): void {
  if (!diagnosticsEncryptionAvailable()) {
    throw new AntigravityHttpDiagnosticsEncryptionRequiredError();
  }
}

/**
 * Encrypt one diagnostic content field. The JSON envelope keeps arbitrary
 * request bodies from being mistaken for an existing `enc:v1:` value by
 * `encrypt()` (which would otherwise skip re-encryption of such plaintext).
 */
export function encryptDiagnosticContent(value: string): string {
  if (!isEncryptionEnabled()) {
    throw new AntigravityHttpDiagnosticsEncryptionRequiredError();
  }
  const plaintext = JSON.stringify({ v: DIAGNOSTIC_CONTENT_ENVELOPE_VERSION, d: value });
  const ciphertext = encrypt(plaintext);
  if (typeof ciphertext !== "string" || !looksEncrypted(ciphertext)) {
    throw new AntigravityHttpDiagnosticsEncryptionRequiredError(
      "Antigravity HTTP diagnostics could not encrypt content with the configured STORAGE_ENCRYPTION_KEY."
    );
  }
  return ciphertext;
}

export function decryptDiagnosticContent(ciphertext: string): string {
  if (!isEncryptionEnabled()) {
    throw new AntigravityHttpDiagnosticsContentUnavailableError("storage_encryption_key_missing");
  }
  if (!looksEncrypted(ciphertext)) {
    throw new AntigravityHttpDiagnosticsContentUnavailableError("legacy_plaintext");
  }
  const plaintext = decrypt(ciphertext, { quiet: true });
  if (typeof plaintext !== "string") {
    throw new AntigravityHttpDiagnosticsContentUnavailableError("storage_encryption_failed");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new AntigravityHttpDiagnosticsContentUnavailableError("storage_encryption_failed");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as { v?: unknown }).v !== DIAGNOSTIC_CONTENT_ENVELOPE_VERSION ||
    typeof (parsed as { d?: unknown }).d !== "string"
  ) {
    throw new AntigravityHttpDiagnosticsContentUnavailableError("storage_encryption_failed");
  }
  return (parsed as { d: string }).d;
}

export function decryptDiagnosticContentRow(
  row: Record<SensitiveContentColumn, string | null>
): Record<SensitiveContentColumn, string | null> {
  const out = {} as Record<SensitiveContentColumn, string | null>;
  for (const column of SENSITIVE_CONTENT_COLUMNS) {
    const value = row[column];
    out[column] = value === null || value === undefined ? null : decryptDiagnosticContent(value);
  }
  return out;
}

export function encryptDiagnosticContentRow(
  row: Record<SensitiveContentColumn, string | null>
): EncryptedContentValues {
  const out = {} as EncryptedContentValues;
  for (const column of SENSITIVE_CONTENT_COLUMNS) {
    const value = row[column];
    out[column] = value === null || value === undefined ? null : encryptDiagnosticContent(value);
  }
  return out;
}

type DiagnosticsStorageHandle = { path: string; db: SqliteAdapter };

declare global {
  var __omnirouteAntigravityHttpDiagnosticsStorage: DiagnosticsStorageHandle | undefined;
}

const DIAGNOSTICS_CONFIG_COLUMNS = [
  "id",
  "enabled",
  "enabled_at",
  "disabled_at",
  "expires_at",
  "connection_filter_json",
  "max_record_bytes",
  "max_total_bytes",
  "max_records",
  "retention_ms",
  "max_stream_fragments",
  "updated_at",
  "evicted_count",
  "dropped_write_count",
  "last_cleanup_at",
] as const;

const DIAGNOSTICS_RECORD_COLUMNS = [
  "id",
  "attempt_id",
  "logical_id",
  "attempt_number",
  "operation",
  "provider",
  "connection_id",
  "model",
  "background",
  "retry_reason",
  "started_at",
  "ended_at",
  "duration_ms",
  "method",
  "url",
  "request_headers_json",
  "request_body",
  "request_bytes",
  "request_truncated",
  "request_body_status",
  "request_body_reason",
  "request_body_encoding",
  "request_body_capture",
  "status",
  "response_headers_json",
  "response_body",
  "response_fragments_json",
  "response_bytes",
  "response_truncated",
  "streaming",
  "error_json",
  "state",
  "outcome",
  "observation_point",
  "transport",
  "no_log",
  "record_bytes",
  "created_at",
  "updated_at",
] as const;

/** Absolute path of the single diagnostics SQLite file (and its -wal/-shm sidecars). */
export function getAntigravityHttpDiagnosticsStoragePath(): string {
  const isCloud = typeof globalThis.caches === "object" && globalThis.caches !== null;
  return path.join(
    resolveWritableDataDir({ isCloud }),
    ANTIGRAVITY_HTTP_DIAGNOSTICS_STORAGE_FILENAME
  );
}

function closeHandle(handle: DiagnosticsStorageHandle | undefined): void {
  if (!handle) return;
  try {
    if (handle.db.open) handle.db.checkpoint("TRUNCATE");
  } catch {
    // Ciphertext can stay in the WAL until the next open; cleanup retries it.
  }
  try {
    if (handle.db.open) handle.db.close();
  } catch {
    // Closing is best effort during resets.
  }
}

/** Close the dedicated diagnostics handle (restore/reset/shutdown). */
export function closeAntigravityHttpDiagnosticsStorage(): void {
  const handle = globalThis.__omnirouteAntigravityHttpDiagnosticsStorage;
  globalThis.__omnirouteAntigravityHttpDiagnosticsStorage = undefined;
  closeHandle(handle);
}

// The main DB restore/reset closes this handle too, so the next access reopens
// the same diagnostics file. Restoring the main database never touches it.
registerDbStateResetter(closeAntigravityHttpDiagnosticsStorage);

function openAntigravityHttpDiagnosticsStorage(create: boolean): SqliteAdapter | null {
  const filePath = getAntigravityHttpDiagnosticsStoragePath();
  const existing = globalThis.__omnirouteAntigravityHttpDiagnosticsStorage;
  if (existing && existing.path === filePath && existing.db.open) return existing.db;
  if (existing) {
    globalThis.__omnirouteAntigravityHttpDiagnosticsStorage = undefined;
    closeHandle(existing);
  }
  if (!create && !fs.existsSync(filePath)) return null;

  if (create) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: DB_SECRET_DIR_MODE });
    chmodQuiet(dir, DB_SECRET_DIR_MODE);
  }

  const db = tryOpenSync(filePath, create ? undefined : { fileMustExist: true });
  if (!db) {
    if (!create) return null;
    throw new Error("Antigravity HTTP diagnostics storage is unavailable");
  }
  try {
    db.pragma("busy_timeout = 2000");
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    // Scrub deleted content from free pages; WAL frames still hold ciphertext
    // only and are truncated by cleanup/close checkpoints.
    db.pragma("secure_delete = ON");
    db.exec(ANTIGRAVITY_HTTP_DIAGNOSTICS_SCHEMA_SQL);
    ensureRequestBodyCaptureColumns(db);
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve the original open/schema error.
    }
    throw error;
  }
  hardenDbFilePermissions(filePath);
  globalThis.__omnirouteAntigravityHttpDiagnosticsStorage = { path: filePath, db };
  return db;
}

/** Open (creating schema if needed) the dedicated diagnostics storage. */
export function getAntigravityHttpDiagnosticsStorage(): SqliteAdapter {
  return openAntigravityHttpDiagnosticsStorage(true) as SqliteAdapter;
}

/**
 * Open the dedicated storage only when it already exists. Used by capture hot
 * path, reads and cleanup so disabled/unused diagnostics create no files.
 */
export function getExistingAntigravityHttpDiagnosticsStorage(): SqliteAdapter | null {
  return openAntigravityHttpDiagnosticsStorage(false);
}

export function checkpointAntigravityHttpDiagnosticsStorage(db: SqliteAdapter): void {
  try {
    db.checkpoint("TRUNCATE");
  } catch {
    // Encryption still protects the WAL frames; the next cleanup retries.
  }
}

function diagnosticsRecordsColumnNames(db: SqliteAdapter): Set<string> {
  try {
    const rows = db
      .prepare("PRAGMA table_info(antigravity_http_diagnostics_records)")
      .all() as Array<{ name?: string }>;
    return new Set(rows.map((row) => row.name).filter((name): name is string => Boolean(name)));
  } catch {
    return new Set();
  }
}

/**
 * Add the request-body completeness fields to a diagnostics file created by
 * an earlier build of this journal. Historical rows did not record why a body
 * was absent, so they are reconstructed conservatively: a stored body is
 * `captured`/`truncated`, GET/HEAD without a body is `not_present`, and any
 * other bodyless row becomes `unavailable` with `legacy_not_recorded` (and is
 * no longer `complete`). The migration is idempotent and only adds columns.
 */
function ensureRequestBodyCaptureColumns(db: SqliteAdapter): void {
  const columns = diagnosticsRecordsColumnNames(db);
  let added = false;
  if (!columns.has("request_body_status")) {
    db.exec(
      "ALTER TABLE antigravity_http_diagnostics_records ADD COLUMN request_body_status TEXT NOT NULL DEFAULT 'legacy'"
    );
    added = true;
  }
  if (!columns.has("request_body_reason")) {
    db.exec("ALTER TABLE antigravity_http_diagnostics_records ADD COLUMN request_body_reason TEXT");
    added = true;
  }
  let addedEncoding = false;
  if (!columns.has("request_body_encoding")) {
    db.exec(
      "ALTER TABLE antigravity_http_diagnostics_records ADD COLUMN request_body_encoding TEXT"
    );
    addedEncoding = true;
  }
  if (!columns.has("request_body_capture")) {
    db.exec(
      "ALTER TABLE antigravity_http_diagnostics_records ADD COLUMN request_body_capture TEXT"
    );
    addedEncoding = true;
  }
  if (addedEncoding) {
    // Rows written before byte-exact capture only ever stored lossy UTF-8
    // text; expose the encoding they were read as and mark fidelity `legacy`.
    db.exec(`
      UPDATE antigravity_http_diagnostics_records
         SET request_body_encoding = 'utf8',
             request_body_capture = 'legacy'
       WHERE request_body IS NOT NULL
         AND request_body_encoding IS NULL
         AND request_body_capture IS NULL;
    `);
  }
  if (!added) return;
  db.exec(`
    UPDATE antigravity_http_diagnostics_records
       SET request_body_status = CASE
             WHEN request_body IS NOT NULL THEN
               CASE WHEN request_truncated = 1 THEN 'truncated' ELSE 'captured' END
             WHEN UPPER(COALESCE(method, 'GET')) IN ('GET', 'HEAD') THEN 'not_present'
             ELSE 'unavailable'
           END,
           request_body_reason = CASE
             WHEN request_body IS NOT NULL AND request_truncated = 1 THEN 'max_record_bytes'
             WHEN request_body IS NULL
               AND UPPER(COALESCE(method, 'GET')) NOT IN ('GET', 'HEAD') THEN 'legacy_not_recorded'
             ELSE NULL
           END
     WHERE request_body_status = 'legacy';

    UPDATE antigravity_http_diagnostics_records
       SET state = 'incomplete'
     WHERE state = 'complete'
       AND request_body_status = 'unavailable'
       AND request_body_reason = 'legacy_not_recorded';
  `);
}

function hasMainTable(db: SqliteAdapter, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(name) as { name?: string } | undefined;
    return row?.name === name;
  } catch {
    return false;
  }
}

function encryptLegacyRecordRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const column of SENSITIVE_CONTENT_COLUMNS) {
    const value = row[column];
    if (value === null || value === undefined) {
      out[column] = null;
    } else if (typeof value === "string" && looksEncrypted(value)) {
      out[column] = value;
    } else if (typeof value === "string") {
      out[column] = encryptDiagnosticContent(value);
    } else {
      // Unexpected non-text content cannot be encrypted safely; drop it.
      out[column] = null;
    }
  }
  return out;
}

function legacyRequestBodyMeta(row: Record<string, unknown>): {
  status: string;
  reason: string | null;
  markIncomplete: boolean;
  encoding: string | null;
  capture: string | null;
} {
  const hasBody = row.request_body !== null && row.request_body !== undefined;
  const explicitEncoding =
    typeof row.request_body_encoding === "string" ? row.request_body_encoding : null;
  const explicitCapture =
    typeof row.request_body_capture === "string" ? row.request_body_capture : null;
  const encoding = hasBody ? (explicitEncoding ?? "utf8") : null;
  const capture = hasBody ? (explicitCapture ?? "legacy") : null;
  if (typeof row.request_body_status === "string" && row.request_body_status) {
    return {
      status: row.request_body_status,
      reason: typeof row.request_body_reason === "string" ? row.request_body_reason : null,
      markIncomplete: false,
      encoding,
      capture,
    };
  }
  const truncated = Number(row.request_truncated) === 1;
  if (hasBody) {
    return {
      status: truncated ? "truncated" : "captured",
      reason: truncated ? "max_record_bytes" : null,
      markIncomplete: false,
      encoding,
      capture,
    };
  }
  const method = String(row.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return { status: "not_present", reason: null, markIncomplete: false, encoding, capture };
  }
  return {
    status: "unavailable",
    reason: "legacy_not_recorded",
    markIncomplete: true,
    encoding,
    capture,
  };
}

/**
 * Move diagnostic rows out of the main database if an earlier build stored
 * them there. The main tables are dropped only after the dedicated file has
 * committed the copied rows; the main WAL is then truncated so no legacy
 * frames remain for the next full-database backup.
 *
 * With no encryption key, legacy rows are deleted instead of copied: storing
 * plaintext in the new journal is forbidden, and leaving them in the main DB
 * would keep them inside future backups.
 *
 * Called from core DB initialization before migrations/backups. Returns true
 * when legacy tables were found and removed.
 */
export function migrateLegacyAntigravityHttpDiagnosticsFromMainDb(mainDb: SqliteAdapter): boolean {
  const hasConfig = hasMainTable(mainDb, "antigravity_http_diagnostics_config");
  const hasRecords = hasMainTable(mainDb, "antigravity_http_diagnostics_records");
  if (!hasConfig && !hasRecords) return false;

  const encryptionAvailable = diagnosticsEncryptionAvailable();
  if (encryptionAvailable) {
    try {
      const storage = getAntigravityHttpDiagnosticsStorage();
      const configRows = hasConfig
        ? (mainDb.prepare("SELECT * FROM antigravity_http_diagnostics_config").all() as Array<
            Record<string, unknown>
          >)
        : [];
      const recordRows = hasRecords
        ? (mainDb.prepare("SELECT * FROM antigravity_http_diagnostics_records").all() as Array<
            Record<string, unknown>
          >)
        : [];

      storage.transaction(() => {
        if (configRows.length > 0) {
          const placeholders = DIAGNOSTICS_CONFIG_COLUMNS.map(() => "?").join(", ");
          const update = DIAGNOSTICS_CONFIG_COLUMNS.map(
            (column) => `${column} = excluded.${column}`
          ).join(", ");
          const insertConfig = storage.prepare(
            `INSERT INTO antigravity_http_diagnostics_config (${DIAGNOSTICS_CONFIG_COLUMNS.join(
              ", "
            )}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${update}`
          );
          for (const row of configRows) {
            insertConfig.run(...DIAGNOSTICS_CONFIG_COLUMNS.map((column) => row[column] ?? null));
          }
        }
        if (recordRows.length > 0) {
          const placeholders = DIAGNOSTICS_RECORD_COLUMNS.map(() => "?").join(", ");
          const insertRecord = storage.prepare(
            `INSERT OR IGNORE INTO antigravity_http_diagnostics_records (${DIAGNOSTICS_RECORD_COLUMNS.join(
              ", "
            )}) VALUES (${placeholders})`
          );
          for (const row of recordRows) {
            const encrypted = encryptLegacyRecordRow(row);
            const requestBodyMeta = legacyRequestBodyMeta(row);
            const state =
              requestBodyMeta.markIncomplete && row.state === "complete" ? "incomplete" : row.state;
            insertRecord.run(
              ...DIAGNOSTICS_RECORD_COLUMNS.map((column) => {
                if (column === "request_body_status") return requestBodyMeta.status;
                if (column === "request_body_reason") return requestBodyMeta.reason;
                if (column === "request_body_encoding") return requestBodyMeta.encoding;
                if (column === "request_body_capture") return requestBodyMeta.capture;
                if (column === "state") return state ?? null;
                return encrypted[column] ?? null;
              })
            );
          }
        }
      })();
    } catch (error) {
      // Leave the legacy tables untouched if the secure move failed; the
      // operator can retry at the next startup. Never log row content.
      console.warn(
        "[DB] Could not move legacy Antigravity diagnostics to dedicated storage:",
        error instanceof Error ? error.message : String(error)
      );
      return false;
    }
  } else if (hasRecords) {
    console.warn(
      "[DB] Dropping legacy Antigravity diagnostics from the main database: " +
        "STORAGE_ENCRYPTION_KEY is not configured, so plaintext rows cannot be moved."
    );
  }

  let previousSecureDelete: unknown;
  try {
    previousSecureDelete = mainDb.pragma("secure_delete", { simple: true });
    if (previousSecureDelete === 0 || previousSecureDelete === "0") {
      mainDb.pragma("secure_delete = ON");
    }
  } catch {
    previousSecureDelete = undefined;
  }
  try {
    mainDb.transaction(() => {
      if (hasRecords) mainDb.exec("DROP TABLE IF EXISTS antigravity_http_diagnostics_records");
      if (hasConfig) mainDb.exec("DROP TABLE IF EXISTS antigravity_http_diagnostics_config");
    })();
    // Remove old main-DB frames so a subsequent backup cannot copy them.
    mainDb.checkpoint("TRUNCATE");
  } catch (error) {
    console.warn(
      "[DB] Could not remove legacy Antigravity diagnostics tables from the main database:",
      error instanceof Error ? error.message : String(error)
    );
    return false;
  } finally {
    if (previousSecureDelete === 0 || previousSecureDelete === "0") {
      try {
        mainDb.pragma("secure_delete = OFF");
      } catch {
        // Connection-local best-effort restore.
      }
    }
  }
  return true;
}
