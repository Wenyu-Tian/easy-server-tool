export const DB_FILENAME: string;
export const LEGACY_BACKUP_DIR: string;

export interface DbDocumentInfo {
  key: string;
  bytes: number;
  updatedAt: string;
}

export interface SessionLogRecord {
  sessionId: string;
  output: string;
  truncated: boolean;
  updatedAt: string;
}

export interface DbMigrationSummary {
  importedDocuments: number;
  importedLogs: number;
  skippedExisting?: number;
  movedFiles: number;
  failedFiles?: string[];
  keys?: string[];
  error?: string;
}

export interface DbInfo {
  path: string;
  dataDir: string;
  driver: string;
  journalMode: string;
  schemaVersion: string;
  fileSizeBytes: number;
  walSizeBytes: number;
  shmSizeBytes: number;
  totalSizeBytes: number;
  openedAt: string;
  migration: DbMigrationSummary | null;
  tables: { kv: number; session_logs: number; meta: number };
  documents: DbDocumentInfo[];
  documentKeys: string[];
  sessionLogIds: string[];
}

export function setDataDirResolver(fn: (() => string) | null): void;
export function openDb(dir?: string): unknown;
export function closeDb(): boolean;
export function getDbPath(dir?: string): string;
export function isDbOpen(): boolean;

export function getDocument(key: string): string | null;
export function hasDocument(key: string): boolean;
export function setDocument(key: string, value: string): void;
export function deleteDocument(key: string): boolean;
export function listDocuments(): DbDocumentInfo[];

export function getSessionLog(sessionId: string): SessionLogRecord | null;
export function hasSessionLog(sessionId: string): boolean;
export function setSessionLog(sessionId: string, output: string, truncated?: boolean): void;
export function deleteSessionLog(sessionId: string): boolean;
export function listSessionLogIds(): string[];

export function getMeta(key: string): string | null;
export function setMeta(key: string, value: string): void;
export function deleteMeta(key: string): boolean;

export function runInTransaction<T>(fn: () => T): T;
export function migrateLegacyData(state: unknown): DbMigrationSummary;
export function getDbInfo(): DbInfo;
export function backupDatabase(destPath: string): { path: string; sizeBytes: number };
