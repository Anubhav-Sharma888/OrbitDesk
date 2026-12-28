import type { D1Database } from './types.js';

export const RATE_LIMIT_RETENTION_MS = 24 * 3600 * 1000;
export const OAUTH_CLIENT_RETENTION_MS = 30 * 24 * 3600 * 1000;
export const CRON_TENANT_CURSOR_KEY = 'cron:tenant_cursor';
export const DEFAULT_GC_LIMIT_PER_TABLE = 200;
const MAX_GC_LIMIT_PER_TABLE = 1000;
// Pre-registered first-party Android PKCE client must never be pruned by DCR GC.
const PROTECTED_OAUTH_CLIENT_ID = 'orbitdesk-android';

export interface PruneExpiredEdgeRowsResult {
 oauthAuthCodes: number;
 oauthTokens: number;
 oauthPendingGoogle: number;
 mcpSessions: number;
 rateLimits: number;
 oauthClients: number;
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
 * edge tables in a single D1 batch. Never deletes the `cron:tenant_cursor` row
 * or the first-party `orbitdesk-android` OAuth client.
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
 const clientCutoffIso = new Date(safeNow - OAUTH_CLIENT_RETENTION_MS).toISOString();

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
   .bind(rateLimitCutoff, CRON_TENANT_CURSOR_KEY, limit),
  db
   .prepare(
    'DELETE FROM oauth_clients WHERE rowid IN (SELECT rowid FROM oauth_clients WHERE created_at <= ? AND client_id != ? AND NOT EXISTS (SELECT 1 FROM oauth_tokens WHERE oauth_tokens.client_id = oauth_clients.client_id AND oauth_tokens.revoked_at IS NULL AND oauth_tokens.expires_at > ?) AND NOT EXISTS (SELECT 1 FROM oauth_auth_codes WHERE oauth_auth_codes.client_id = oauth_clients.client_id AND oauth_auth_codes.consumed_at IS NULL AND oauth_auth_codes.expires_at > ?) LIMIT ?)'
   )
   .bind(clientCutoffIso, PROTECTED_OAUTH_CLIENT_ID, safeNow, safeNow, limit)
 ]);

 const oauthAuthCodes = readChanges(results[0]);
 const oauthTokens = readChanges(results[1]);
 const oauthPendingGoogle = readChanges(results[2]);
 const mcpSessions = readChanges(results[3]);
 const rateLimits = readChanges(results[4]);
 const oauthClients = readChanges(results[5]);
 const total = oauthAuthCodes + oauthTokens + oauthPendingGoogle + mcpSessions + rateLimits + oauthClients;

 return {
  oauthAuthCodes,
  oauthTokens,
  oauthPendingGoogle,
  mcpSessions,
  rateLimits,
  oauthClients,
  total
 };
}
