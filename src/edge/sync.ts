import {
  AppError,
  type CalendarView,
  type Clock,
  type ConnectionView,
  type Ids,
  type SourceItem,
} from '../shared/contracts.js';
import { TaskService } from '../tasks/task-service.js';
import { sourceKey } from '../tasks/correlate.js';
import { EdgeD1Store } from './d1-store.js';
import {
  listCalendarsAsync,
  syncClassroomAsync,
  syncGmailAsync,
} from './google-async.js';
import { getGoogleAccessToken, getMicrosoftAccessToken, getZohoAccessToken, type OAuthHandlerOptions } from './oauth21.js';
import { listZohoMessagesLiveAsync } from './zoho-async.js';
import { listMicrosoftCalendarsAsync, listMicrosoftMessagesLiveAsync } from './microsoft-async.js';
import { scrubKey } from './agent/ai-provider.js';
import { addActivity } from './runtime.js';
import type { EdgeEnv } from './types.js';

export const MAX_SYNC_SUBREQUESTS = 40; // Stay safely under Cloudflare Workers Free 50-subrequest limit

export async function syncTenantAsync(
  env: EdgeEnv,
  tenantId: string,
  store: EdgeD1Store,
  clock: Clock,
  ids: Ids,
  options: OAuthHandlerOptions = {}
): Promise<{ syncedAccounts: number; sourcesAdded: number; calendarsFound: number; warnings: string[] }> {
  const allAccounts = store
    .list<ConnectionView>('edge_connections')
    .map(r => r.data)
    .filter(a => a.status !== 'disconnected' && !a.paused);
  const warnings: string[] = [];
  let syncedAccounts = 0;
  let sourcesAdded = 0;
  let calendarsFound = 0;
  if (allAccounts.length === 0) {
    return { syncedAccounts, sourcesAdded, calendarsFound, warnings };
  }

  // Round-robin account order so every account gets fair progress inside the 50-subrequest free cap.
  const cursorRow = store.get<{ nextIndex?: number }>('sync_meta', 'cursor');
  const startIdx = Math.max(0, Number(cursorRow?.data?.nextIndex ?? 0)) % allAccounts.length;
  const accounts = [...allAccounts.slice(startIdx), ...allAccounts.slice(0, startIdx)];
  store.put('sync_meta', 'cursor', { nextIndex: (startIdx + 1) % allAccounts.length }, cursorRow?.version ?? null);

  let usedSubrequests = 0;
  const baseFetch = options.fetchImpl ?? fetch;
  const budgetedFetch: typeof fetch = (input, init) => {
    if (usedSubrequests >= MAX_SYNC_SUBREQUESTS) {
      return Promise.reject(new AppError('SYNC_BUDGET_REACHED', 'Sync paused safely for this round; tap Sync now for the next batch.'));
    }
    usedSubrequests++;
    return baseFetch(input, init);
  };
  const budgetedOptions: OAuthHandlerOptions = { ...options, fetchImpl: budgetedFetch };

  const tasksSvc = new TaskService(store, clock, ids);

  for (const account of accounts) {
    if (usedSubrequests > MAX_SYNC_SUBREQUESTS - 10 && syncedAccounts > 0) {
      warnings.push(`${account.email}: deferred to next sync to stay within Cloudflare free subrequest limits`);
      continue;
    }
    try {
      if (account.provider === 'zoho') {
        const { accessToken, grant } = await getZohoAccessToken(env, tenantId, account.id, budgetedOptions);
        const listed = await listZohoMessagesLiveAsync({
          region: grant.region,
          accessToken,
          accountId: grant.accountId,
          limit: 8,
          fetchImpl: budgetedFetch,
        });
        for (const msg of listed.messages) {
          const safeZohoMsgId = `zoho_${String(msg.messageId).replace(/[^-A-Za-z0-9_]/g, '_').slice(0, 110)}`;
          const item: SourceItem = {
            connectionId: account.id,
            id: safeZohoMsgId,
            type: 'gmail',
            title: msg.subject || '(No subject)',
            text: msg.snippet || msg.subject || '',
            receivedAt: msg.receivedAt || clock.iso(),
            updatedAt: msg.receivedAt || clock.iso(),
            sender: msg.fromAddress || msg.sender || undefined,
            threadId: msg.threadId || msg.messageId,
          };
          tasksSvc.importSource(item);
          sourcesAdded++;
        }
        const row = store.get<ConnectionView>('edge_connections', account.id);
        if (row) {
          store.put(
            'edge_connections',
            account.id,
            { ...row.data, status: 'active', lastSync: clock.iso(), error: undefined },
            row.version
          );
        }
        syncedAccounts++;
        continue;
      }

      if (account.provider === 'microsoft') {
        const { accessToken, grant } = await getMicrosoftAccessToken(env, tenantId, account.id, budgetedOptions);
        const caps = new Set(grant.capabilities);
        if (caps.has('mail.read')) {
          const listed = await listMicrosoftMessagesLiveAsync({
            accessToken,
            limit: 8,
            fetchImpl: budgetedFetch,
          });
          for (const msg of listed.messages) {
            const safeMsId = `ms_${String(msg.messageId).replace(/[^-A-Za-z0-9_]/g, '_').slice(0, 110)}`;
            const item: SourceItem = {
              connectionId: account.id,
              id: safeMsId,
              type: 'gmail',
              title: msg.subject || '(No subject)',
              text: msg.bodyPreview || msg.subject || '',
              receivedAt: msg.receivedAt || clock.iso(),
              updatedAt: msg.receivedAt || clock.iso(),
              sender: msg.fromAddress || msg.from || undefined,
              threadId: msg.conversationId || msg.messageId,
            };
            tasksSvc.importSource(item);
            sourcesAdded++;
          }
        }
        if (caps.has('calendar.list') || caps.has('calendar.read') || caps.has('calendar.write')) {
          const cals = await listMicrosoftCalendarsAsync({
            accessToken,
            connectionId: account.id,
            fetchImpl: budgetedFetch,
          });
          for (const cal of cals) {
            const key = `cal:${account.id}:${ids.hash(cal.id)}`;
            const existing = store.get<CalendarView>('calendars', key);
            store.put('calendars', key, cal, existing?.version ?? null);
            calendarsFound++;
          }
        }
        const row = store.get<ConnectionView>('edge_connections', account.id);
        if (row) {
          store.put(
            'edge_connections',
            account.id,
            { ...row.data, status: 'active', lastSync: clock.iso(), error: undefined },
            row.version
          );
        }
        syncedAccounts++;
        continue;
      }

      const { accessToken, grant } = await getGoogleAccessToken(env, tenantId, account.id, budgetedOptions);
      const caps = new Set(grant.capabilities);
      const jobs: Promise<void>[] = [];

      if (caps.has('mail.read')) {
        jobs.push(
          syncGmailAsync({
            accessToken,
            connectionId: account.id,
            maxMessages: 6,
            maxPages: 1,
            concurrency: 4,
            clock,
            fetchImpl: budgetedFetch,
          }).then(res => {
            for (const item of res.items) {
              // TaskService.importSource uses canonical sourceKey() AND creates/updates real tasks!
              tasksSvc.importSource(item);
              sourcesAdded++;
            }
          })
        );
      }

      if (caps.has('classroom.read')) {
        jobs.push(
          syncClassroomAsync({
            accessToken,
            connectionId: account.id,
            maxCourses: 5,
            maxCourseworkPerCourse: 10,
            maxPages: 1,
            concurrency: 3,
            clock,
            fetchImpl: budgetedFetch,
          }).then(res => {
            for (const item of res.items) {
              const key = sourceKey(item);
              const existing = store.get<SourceItem>('sources', key);
              const nextItem: SourceItem =
                (item as SourceItem & { submissionError?: boolean }).submissionError && existing?.data.submissionState
                  ? { ...item, submissionState: existing.data.submissionState }
                  : item;
              tasksSvc.importSource(nextItem);
              sourcesAdded++;
            }
          })
        );
      }

      if (caps.has('calendar.list') || caps.has('calendar.read') || caps.has('calendar.write')) {
        jobs.push(
          listCalendarsAsync({
            accessToken,
            connectionId: account.id,
            fetchImpl: budgetedFetch,
          }).then(cals => {
            for (const cal of cals) {
              // Match AppService & remote.ts canonical calendar row key (safe hash for '@' in calendar IDs).
              const key = `cal:${account.id}:${ids.hash(cal.id)}`;
              const existing = store.get<CalendarView>('calendars', key);
              store.put('calendars', key, cal, existing?.version ?? null);
              calendarsFound++;
            }
          })
        );
      }

      await Promise.all(jobs);
      const row = store.get<ConnectionView>('edge_connections', account.id);
      if (row) {
        store.put(
          'edge_connections',
          account.id,
          { ...row.data, status: 'active', lastSync: clock.iso(), error: undefined },
          row.version
        );
      }
      syncedAccounts++;
    } catch (err) {
      const msg = scrubKey(err instanceof Error ? err.message : 'Account sync failed', env);
      warnings.push(`${account.email}: ${msg}`);
      const row = store.get<ConnectionView>('edge_connections', account.id);
      if (row) {
        store.put(
          'edge_connections',
          account.id,
          {
            ...row.data,
            status: err instanceof AppError && err.code === 'REAUTH_REQUIRED' ? 'reconnect' : row.data.status,
            error: msg,
          },
          row.version
        );
      }
    }
  }

  addActivity(store, clock, ids, {
    kind: 'sync',
    status: warnings.length ? 'warning' : 'success',
    message: warnings.length
      ? `Synced ${syncedAccounts} account(s) with ${warnings.length} warning(s).`
      : `Synced ${syncedAccounts} account(s) (${sourcesAdded} sources, ${calendarsFound} calendars).`,
  });

  return { syncedAccounts, sourcesAdded, calendarsFound, warnings };
}
