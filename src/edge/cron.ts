import {
  AppError,
  type ChatMessage,
  type Clock,
  type Ids,
  type ReplyDraft,
  type Task,
} from '../shared/contracts.js';
import { EdgeD1Store } from './d1-store.js';
import { createEdgeSecretVault, type OAuthHandlerOptions } from './oauth21.js';
import { pruneExpiredEdgeRows, type PruneExpiredEdgeRowsResult } from './gc.js';
import { loadTenantAiKeyMap } from './ai-keys.js';
import {
  ROUTINES_KIND,
  isRoutineDue,
  listRoutines,
  localDateKeyAndClock,
  recordRoutineOutcome,
} from './routines.js';
import { AI_USAGE_META_KIND } from './ai-usage.js';
import { PUSH_SUBS_KIND } from './push.js';
import { getVapidConfig, sendPushToTenant } from './push-send.js';
import { buildAiStatus, scrubKey, type TenantAiKeyMap } from './agent/ai-provider.js';
import { ensureRoutineConversation } from './agent/helpers.js';
import {
  addActivity,
  edgeIds,
  nowClock,
  readSettingsFromStore,
  type ExecutionContextLike,
  type ScheduledEventLike,
} from './runtime.js';
import { AGENT_STREAM_KINDS, CRON_SYNC_KINDS } from './state-kinds.js';
import { syncTenantAsync } from './sync.js';
import { resolveEffectiveEnv } from './bootstrap.js';
import type { EdgeEnv, TenantContext } from './types.js';

export const MAX_CRON_TENANTS = 25;
export const MAX_CRON_SUBREQUESTS = 45;
export const CRON_TENANT_CURSOR_KEY = 'cron:tenant_cursor';

export type CronAgentRunner = (
  env: EdgeEnv,
  store: EdgeD1Store,
  tenant: TenantContext,
  payload: Record<string, unknown>,
  clock: Clock,
  ids: Ids,
  options: OAuthHandlerOptions,
  tenantAiKeys: TenantAiKeyMap,
  isUnattendedRoutine: boolean,
  allowCalendarWrite: boolean
) => Promise<{ assistantMessage: ChatMessage; [key: string]: unknown }>;

export interface EdgeScheduledResult {
  checkedTenants: number;
  syncedTenants: number;
  warnings: string[];
  prunedRows: PruneExpiredEdgeRowsResult | null;
}

export async function runEdgeScheduled(
  _event: ScheduledEventLike,
  rawEnv: EdgeEnv,
  _ctx: ExecutionContextLike | undefined,
  options: OAuthHandlerOptions,
  runEdgeAgentCommand: CronAgentRunner
): Promise<EdgeScheduledResult> {
  const { env } = await resolveEffectiveEnv(rawEnv);
  const clock = nowClock(options.now ?? Date.now);
  const ids = edgeIds();
  const warnings: string[] = [];

  let prunedRows: PruneExpiredEdgeRowsResult | null = null;
  try {
    prunedRows = await pruneExpiredEdgeRows(env.DB, clock.now(), 200);
  } catch (err) {
    warnings.push(scrubKey(err instanceof Error ? err.message : 'D1 GC prune failed', env));
  }

  const limit = Math.min(
    MAX_CRON_TENANTS,
    Math.max(1, Number.parseInt(env.MAX_BETA_TENANTS ?? '', 10) || MAX_CRON_TENANTS)
  );

  // Round-robin tenant selection persisted in rate_limits to prevent starvation.
  const cursorRow = await env.DB.prepare('SELECT updated_at FROM rate_limits WHERE bucket_key = ?')
    .bind(CRON_TENANT_CURSOR_KEY)
    .first<{ updated_at?: string }>();
  const afterTenantId = typeof cursorRow?.updated_at === 'string' ? cursorRow.updated_at : '';

  const afterRes = afterTenantId
    ? await env.DB.prepare(
        'SELECT tenant_id, email FROM tenants WHERE tenant_id > ? ORDER BY tenant_id ASC LIMIT ?'
      )
        .bind(afterTenantId, limit)
        .all<{ tenant_id: string; email?: string }>()
    : await env.DB.prepare('SELECT tenant_id, email FROM tenants ORDER BY tenant_id ASC LIMIT ?')
        .bind(limit)
        .all<{ tenant_id: string; email?: string }>();

  const batch = [...(afterRes.results ?? [])];
  if (afterTenantId && batch.length < limit) {
    const remaining = limit - batch.length;
    const wrapRes = await env.DB.prepare('SELECT tenant_id, email FROM tenants ORDER BY tenant_id ASC LIMIT ?')
      .bind(remaining)
      .all<{ tenant_id: string; email?: string }>();
    const seen = new Set(batch.map(r => r.tenant_id));
    for (const r of wrapRes.results ?? []) {
      if (!seen.has(r.tenant_id) && batch.length < limit) {
        batch.push(r);
        seen.add(r.tenant_id);
      }
    }
  }

  let cronSubrequestsUsed = 0;
  const baseCronFetch = options.fetchImpl ?? globalThis.fetch;
  const cronBudgetedFetch: typeof fetch = (input, init) => {
    if (cronSubrequestsUsed >= MAX_CRON_SUBREQUESTS) {
      return Promise.reject(
        new AppError('SYNC_BUDGET_REACHED', 'Scheduled run reached shared subrequest limit; remaining work deferred to next tick.')
      );
    }
    cronSubrequestsUsed++;
    return baseCronFetch(input, init);
  };
  const cronBudgetedOptions: OAuthHandlerOptions = { ...options, fetchImpl: cronBudgetedFetch };

  let checkedTenants = 0;
  let syncedTenants = 0;
  let lastProcessedTenantId = '';

  for (const row of batch) {
    if (cronSubrequestsUsed >= MAX_CRON_SUBREQUESTS) break;
    const prevProcessedTenantId = lastProcessedTenantId;
    checkedTenants++;
    lastProcessedTenantId = row.tenant_id;
    let tenantAiKeys: TenantAiKeyMap = {};
    try {
      // Load only minimal metadata first so disabled tenants never trigger full D1 record scans.
      const store = await EdgeD1Store.loadKinds(
        env.DB,
        row.tenant_id,
        ['settings', ROUTINES_KIND, AI_USAGE_META_KIND],
        clock
      );
      const settings = readSettingsFromStore(store);
      if (!settings.automationEnabled) continue;

      // Load tenant encrypted BYOK AI keys (zero cost when no ai_keys:* rows exist).
      if (env.ORBITDESK_MASTER_KEY?.trim()) {
        try {
          const vault = createEdgeSecretVault(env, row.tenant_id, clock);
          tenantAiKeys = await loadTenantAiKeyMap(vault);
        } catch (err) {
          warnings.push(scrubKey(err instanceof Error ? err.message : 'Failed to load tenant AI keys', env));
        }
      }

      const tenantEmail =
        row.email?.trim() ||
        (env.ORBITDESK_MODE === 'beta_multi_tenant' ? 'unknown@local' : env.OWNER_EMAIL || 'owner@local');

      // Run at most 1 due scheduled routine FIRST (skipping full syncTenantAsync on that tick)
      // to protect the shared per-invocation subrequest budget. Unattended runs forbid external writes
      // except Calendar when explicitly opted in via allowCalendarWrite.
      const dueRoutines = listRoutines(store, clock.now()).filter(r => isRoutineDue(r, clock.now()));
      if (dueRoutines.length > 0) {
        const routine = dueRoutines[0];
        const dateKey = localDateKeyAndClock(clock.now(), routine.timeZone).dateKey;
        const aiStatus = buildAiStatus(env, settings, tenantAiKeys, tenantEmail);
        if (!aiStatus.configured) {
          recordRoutineOutcome(store, clock, routine.id, {
            dateKey,
            status: 'skipped',
            summary: 'AI is not enabled or no confirmed API key is configured. Enable AI and save a key in Settings.',
          });
          addActivity(store, clock, ids, {
            kind: 'routine.run',
            status: 'warning',
            message: `Skipped routine "${routine.title}" (AI not configured).`,
          });
        } else {
          if (cronSubrequestsUsed >= MAX_CRON_SUBREQUESTS - 2) {
            // Defer cleanly to next tick without advancing cursor past this tenant.
            checkedTenants--;
            lastProcessedTenantId = prevProcessedTenantId;
            break;
          }
          await store.ensureKinds([...AGENT_STREAM_KINDS, PUSH_SUBS_KIND]);
          const conversationId = ensureRoutineConversation(store, clock, ids, routine);
          const tenantCtx: TenantContext = {
            tenantId: row.tenant_id,
            email: tenantEmail,
            scopes: [],
          };
          try {
            const agentRes = await runEdgeAgentCommand(
              env,
              store,
              tenantCtx,
              {
                conversationId,
                text: routine.prompt,
                ...(routine.allowedConnectionIds ? { allowedConnectionIds: routine.allowedConnectionIds } : {}),
              },
              clock,
              ids,
              cronBudgetedOptions,
              tenantAiKeys,
              true,
              routine.allowCalendarWrite === true
            );
            const summaryPreview = scrubKey(agentRes.assistantMessage.text, env, tenantAiKeys).slice(0, 280);
            recordRoutineOutcome(store, clock, routine.id, {
              dateKey,
              status: 'success',
              summary: summaryPreview,
              conversationId,
            });
            addActivity(store, clock, ids, {
              kind: 'routine.run',
              status: 'success',
              message: `Ran scheduled routine "${routine.title}".`,
            });
            if (getVapidConfig(env) && cronSubrequestsUsed < MAX_CRON_SUBREQUESTS - 1) {
              await sendPushToTenant(
                store,
                clock,
                env,
                {
                  title: `Routine: ${routine.title}`,
                  body: summaryPreview || 'Scheduled task finished cleanly.',
                  url: '/',
                  tag: `routine-${routine.id}`,
                },
                {
                  fetchImpl: cronBudgetedFetch,
                  now: options.now,
                  maxDevices: Math.max(1, MAX_CRON_SUBREQUESTS - cronSubrequestsUsed),
                }
              );
            }
          } catch (err) {
            const errMsg = scrubKey(err instanceof Error ? err.message : 'Scheduled routine failed.', env, tenantAiKeys).slice(0, 280);
            recordRoutineOutcome(store, clock, routine.id, {
              dateKey,
              status: 'error',
              summary: errMsg,
              conversationId,
            });
            addActivity(store, clock, ids, {
              kind: 'routine.run',
              status: 'error',
              message: `Scheduled routine "${routine.title}" failed: ${errMsg}`,
            });
            warnings.push(`Routine "${routine.title}": ${errMsg}`);
          }
        }
      } else {
        await store.ensureKinds(
          getVapidConfig(env) ? [...CRON_SYNC_KINDS, 'drafts', PUSH_SUBS_KIND] : CRON_SYNC_KINDS
        );
        const result = await syncTenantAsync(env, row.tenant_id, store, clock, ids, cronBudgetedOptions);
        warnings.push(...result.warnings);
        if (getVapidConfig(env) && cronSubrequestsUsed < MAX_CRON_SUBREQUESTS - 1) {
          const todayKey = localDateKeyAndClock(clock.now(), settings.timeZone).dateKey;
          const digestMeta = store.get<{ lastSentDateKey?: string }>('ai_usage_meta', 'push_daily_digest');
          if (digestMeta?.data?.lastSentDateKey !== todayKey) {
            const pendingDrafts = store
              .list<ReplyDraft>('drafts')
              .filter(r => r.data.status === 'draft').length;
            const dueToday = store
              .list<Task>('tasks')
              .filter(
                r =>
                  r.data.status === 'open' &&
                  r.data.officialDue?.kind === 'date' &&
                  r.data.officialDue.date <= todayKey
              ).length;
            if (pendingDrafts > 0 || dueToday > 0) {
              const parts: string[] = [];
              if (dueToday > 0) parts.push(`${dueToday} deadline${dueToday === 1 ? '' : 's'} due`);
              if (pendingDrafts > 0) parts.push(`${pendingDrafts} draft${pendingDrafts === 1 ? '' : 's'} awaiting approval`);
              const pushRes = await sendPushToTenant(
                store,
                clock,
                env,
                {
                  title: 'OrbitDesk Daily Heads-Up',
                  body: `${parts.join(' · ')}. Open OrbitDesk to review.`,
                  url: '/',
                  tag: `daily-digest-${todayKey}`,
                },
                {
                  fetchImpl: cronBudgetedFetch,
                  now: options.now,
                  maxDevices: Math.max(1, MAX_CRON_SUBREQUESTS - cronSubrequestsUsed),
                }
              );
              if (pushRes.delivered > 0) {
                store.put(
                  'ai_usage_meta',
                  'push_daily_digest',
                  { lastSentDateKey: todayKey },
                  digestMeta?.version ?? null
                );
              }
            }
          }
        }
      }

      if (store.isDirty()) await store.flush();
      syncedTenants++;
    } catch (err) {
      warnings.push(scrubKey(err instanceof Error ? err.message : 'Scheduled sync error', env, tenantAiKeys));
    }
  }

  if (lastProcessedTenantId) {
    await env.DB.prepare(
      'INSERT OR REPLACE INTO rate_limits (bucket_key, window_start, count, updated_at) VALUES (?, ?, ?, ?)'
    )
      .bind(CRON_TENANT_CURSOR_KEY, clock.now(), checkedTenants, lastProcessedTenantId)
      .run();
  }

  return { checkedTenants, syncedTenants, warnings, prunedRows };
}
