import type { D1Database } from './types.js';

export const RATE_LIMIT_RETENTION_MS = 24 * 3600 * 1000;
export const CRON_TENANT_CURSOR_KEY = 'cron:tenant_cursor';
export const DEFAULT_GC_LIMIT_PER_TABLE = 200;
const MAX_GC_LIMIT_PER_TABLE = 1000;

export interface PruneExpiredEdgeRowsResult {
 oauthAuthCodes: number;
 oauthTokens: number;
 oauthPendingGoogle: number;
 mcpSessions: number;
 rateLimits: number;
 total: number;
}

function readChanges(result: { meta?: { changes?: number } } | undefined): number {
 const changes = result?.meta?.changes;
 return typeof changes === 'number' && Number.isFinite(changes) && changes > 0
  ? Math.floor(changes)
  : 0;
}

/**
 * Deletes bounded batches of expired/consumed/revoked operational rows across
 * edge tables in a single D1 batch. Never deletes the `cron:tenant_cursor` row.
 */
export async function pruneExpiredEdgeRows(
 db: D1Database,
 nowMs: number,
 limitPerTable = DEFAULT_GC_LIMIT_PER_TABLE
): Promise<PruneExpiredEdgeRowsResult> {
 const safeNow = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
 const limit =
  typeof limitPerTable === 'number' && Number.isFinite(limitPerTable)
   ? Math.max(1, Math.min(MAX_GC_LIMIT_PER_TABLE, Math.floor(limitPerTable)))
   : DEFAULT_GC_LIMIT_PER_TABLE;
 const rateLimitCutoff = safeNow - RATE_LIMIT_RETENTION_MS;

 const results = await db.batch([
  db
   .prepare(
    'DELETE FROM oauth_auth_codes WHERE rowid IN (SELECT rowid FROM oauth_auth_codes WHERE expires_at <= ? OR consumed_at IS NOT NULL LIMIT ?)'
   )
   .bind(safeNow, limit),
  db
   .prepare(
    'DELETE FROM oauth_tokens WHERE rowid IN (SELECT rowid FROM oauth_tokens WHERE expires_at <= ? OR revoked_at IS NOT NULL LIMIT ?)'
   )
   .bind(safeNow, limit),
  db
   .prepare(
    'DELETE FROM oauth_pending_google WHERE rowid IN (SELECT rowid FROM oauth_pending_google WHERE expires_at <= ? LIMIT ?)'
   )
   .bind(safeNow, limit),
  db
   .prepare(
    'DELETE FROM mcp_sessions WHERE rowid IN (SELECT rowid FROM mcp_sessions WHERE expires_at <= ? LIMIT ?)'
   )
   .bind(safeNow, limit),
  db
   .prepare(
    'DELETE FROM rate_limits WHERE rowid IN (SELECT rowid FROM rate_limits WHERE window_start <= ? AND bucket_key != ? LIMIT ?)'
   )
   .bind(rateLimitCutoff, CRON_TENANT_CURSOR_KEY, limit)
 ]);

 const oauthAuthCodes = readChanges(results[0]);
 const oauthTokens = readChanges(results[1]);
 const oauthPendingGoogle = readChanges(results[2]);
 const mcpSessions = readChanges(results[3]);
 const rateLimits = readChanges(results[4]);
 const total = oauthAuthCodes + oauthTokens + oauthPendingGoogle + mcpSessions + rateLimits;

 return {
  oauthAuthCodes,
  oauthTokens,
  oauthPendingGoogle,
  mcpSessions,
  rateLimits,
  total
 };
}
