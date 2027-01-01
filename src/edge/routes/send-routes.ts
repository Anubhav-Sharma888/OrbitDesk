import {
  AppError,
  type Clock,
  type ConnectionView,
  type Ids,
  type ReplyDraft,
} from '../../shared/contracts.js';
import { EdgeD1Store, sha256Hex } from '../d1-store.js';
import {
  deleteGmailDraftAsync,
  getGmailDraftAsync,
  sendGmailReplyAsync,
} from '../google-async.js';
import {
  authenticateSessionCookie,
  getGoogleAccessToken,
  getMicrosoftAccessToken,
  getZohoAccessToken,
  isSameOriginPost,
  timingSafeEqual,
  type OAuthHandlerOptions,
} from '../oauth21.js';
import { sendZohoConfirmedMessageAsync } from '../zoho-async.js';
import { sendMicrosoftConfirmedMessageAsync } from '../microsoft-async.js';
import {
  GMAIL_COMPOSE_SCOPE,
  isGmailDraftMatchingLocal,
  isReplyDraft,
} from '../agent/helpers.js';
import { scrubKey } from '../agent/ai-provider.js';
import {
  addActivity,
  edgeIds,
  formatServerTiming,
  nowClock,
  readJsonLimited,
  readSettingsFromStore,
  type EdgeWorkerOptions,
  type ExecutionContextLike,
} from '../runtime.js';
import { loadTenantAiKeyMap } from '../ai-keys.js';
import { createEdgeSecretVault } from '../oauth21.js';
import {
  extractAndPersistDraftStyleMemory,
  MEMORY_FACTS_KIND,
  MEMORY_META_KIND,
  MEMORY_PROFILES_KIND,
} from '../memory.js';
import { kindsForRpcCommand } from '../state-kinds.js';
import { jsonResp } from './static.js';
import type { EdgeEnv, TenantContext } from '../types.js';

export async function executeConfirmedDraftSend(
  env: EdgeEnv,
  store: EdgeD1Store,
  tenant: TenantContext,
  payload: Record<string, unknown>,
  clock: Clock,
  ids: Ids,
  options: OAuthHandlerOptions
): Promise<{ draftId: string; status: 'sent'; messageId: string; threadId: string }> {
  const draftId = typeof payload.id === 'string' ? payload.id : '';
  const version = Number(payload.version);
  const instruction = payload.instruction;
  if (!draftId || !Number.isInteger(version) || instruction !== 'send') {
    throw new AppError('CONFIRMATION_REQUIRED', 'Explicit instruction="send", draft id, and exact saved version are required.');
  }

  const row = store.get<ReplyDraft>('drafts', draftId);
  if (!row) throw new AppError('NOT_FOUND', 'Reply draft not found.');
  const draft = row.data;
  if (draft.version !== version) {
    throw new AppError('VERSION_CONFLICT', 'This draft changed on another device. Reload and review the latest version.');
  }
  if (draft.importedUnreviewed) {
    throw new AppError('REVIEW_REQUIRED', 'Review and keep this imported draft before sending.');
  }
  if (['sent', 'pending', 'unknown'].includes(draft.status)) {
    throw new AppError('DRAFT_LOCKED', `Draft is already "${draft.status}"; automatic retry is disabled.`);
  }
  if (!draft.userContent.trim() || !draft.body.trim() || !draft.to.length) {
    throw new AppError('CONTENT_REQUIRED', 'Add recipients, your reply content, and a draft body before sending.');
  }

  // Optional exact-recipient / exact-subject verification when provided by /api/drafts/send.
  if (Array.isArray(payload.to)) {
    const expectedTo = payload.to.map(x => String(x).trim().toLowerCase()).sort().join(',');
    const actualTo = draft.to.map(x => x.trim().toLowerCase()).sort().join(',');
    if (expectedTo !== actualTo) {
      throw new AppError('VERSION_CONFLICT', 'Recipients do not match the saved draft version.');
    }
  }
  if (typeof payload.subject === 'string' && payload.subject.trim() !== draft.subject.trim()) {
    throw new AppError('VERSION_CONFLICT', 'Subject does not match the saved draft version.');
  }
  if (typeof payload.bodyHash === 'string' && payload.bodyHash.trim()) {
    const canonical = `${draft.to.map(a => a.trim().toLowerCase()).sort().join(',')}\0${draft.subject.trim()}\0${draft.body.replace(/\r\n?/g, '\n').trim()}`;
    const expectedHash = await sha256Hex(canonical);
    if (!timingSafeEqual(payload.bodyHash.trim().toLowerCase(), expectedHash.toLowerCase())) {
      throw new AppError('VERSION_CONFLICT', 'Draft bodyHash does not match the saved draft version.');
    }
  }

  const connRow = store.get<ConnectionView>('edge_connections', draft.connectionId);
  if (connRow?.data?.provider === 'zoho') {
    const { accessToken, grant } = await getZohoAccessToken(env, tenant.tenantId, draft.connectionId, options);
    // Durable pending marker BEFORE calling Zoho Mail (fail-closed against duplicate sends!).
    const pendingDraft: ReplyDraft = {
      ...draft,
      status: 'pending',
      version: draft.version + 1,
      updatedAt: clock.iso(),
    };
    store.put('drafts', draft.id, pendingDraft, draft.version);
    await store.flush();

    try {
      const sent = await sendZohoConfirmedMessageAsync({
        region: grant.region,
        accessToken,
        accountId: grant.accountId,
        fromAddress: grant.email,
        toAddress: draft.to.join(', '),
        subject: draft.subject,
        content: draft.body,
        mailFormat: 'plaintext',
        fetchImpl: options.fetchImpl,
      });
      const completed: ReplyDraft = {
        ...pendingDraft,
        status: 'sent',
        version: pendingDraft.version + 1,
        updatedAt: clock.iso(),
      };
      store.put('drafts', draft.id, completed, pendingDraft.version);
      addActivity(store, clock, ids, {
        kind: 'draft.send',
        status: 'success',
        message: `Sent approved Zoho Mail reply to ${draft.to.join(', ')} — "${draft.subject}" (v${draft.version}).`,
      });
      return { draftId: draft.id, status: 'sent', messageId: sent.messageId, threadId: draft.threadId || sent.messageId };
    } catch (err) {
      const unknown: ReplyDraft = {
        ...pendingDraft,
        status: 'unknown',
        version: pendingDraft.version + 1,
        updatedAt: clock.iso(),
      };
      store.put('drafts', draft.id, unknown, pendingDraft.version);
      addActivity(store, clock, ids, {
        kind: 'draft.send',
        status: 'unknown',
        message: `Zoho Mail send outcome unknown for "${draft.subject}". Automatic retry disabled.`,
      });
      throw err;
    }
  }

  if (connRow?.data?.provider === 'microsoft') {
    const { accessToken, grant } = await getMicrosoftAccessToken(env, tenant.tenantId, draft.connectionId, options);
    if (!grant.capabilities.includes('mail.send')) {
      throw new AppError(
        'INSUFFICIENT_SCOPE',
        'This Outlook / Microsoft 365 account does not have Mail.Send permission. Reconnect this account in Accounts and enable approved replies.'
      );
    }
    const pendingDraft: ReplyDraft = {
      ...draft,
      status: 'pending',
      version: draft.version + 1,
      updatedAt: clock.iso(),
    };
    store.put('drafts', draft.id, pendingDraft, draft.version);
    await store.flush();

    try {
      await sendMicrosoftConfirmedMessageAsync({
        accessToken,
        to: draft.to,
        subject: draft.subject,
        body: draft.body,
        fetchImpl: options.fetchImpl,
      });
      const completed: ReplyDraft = {
        ...pendingDraft,
        status: 'sent',
        version: pendingDraft.version + 1,
        updatedAt: clock.iso(),
      };
      store.put('drafts', draft.id, completed, pendingDraft.version);
      addActivity(store, clock, ids, {
        kind: 'draft.send',
        status: 'success',
        message: `Sent approved Outlook reply to ${draft.to.join(', ')} — "${draft.subject}" (v${draft.version}).`,
      });
      return {
        draftId: draft.id,
        status: 'sent',
        messageId: draft.messageId || `ms_sent_${draft.id}`,
        threadId: draft.threadId || draft.id,
      };
    } catch (err) {
      const unknown: ReplyDraft = {
        ...pendingDraft,
        status: 'unknown',
        version: pendingDraft.version + 1,
        updatedAt: clock.iso(),
      };
      store.put('drafts', draft.id, unknown, pendingDraft.version);
      addActivity(store, clock, ids, {
        kind: 'draft.send',
        status: 'unknown',
        message: `Outlook send outcome unknown for "${draft.subject}". Automatic retry disabled.`,
      });
      throw err;
    }
  }

  const { accessToken, grant } = await getGoogleAccessToken(env, tenant.tenantId, draft.connectionId, options);
  if (!grant.capabilities.includes('mail.send')) {
    throw new AppError(
      'INSUFFICIENT_SCOPE',
      'This Google account does not have Gmail send permission (mail.send). Reconnect this account in Accounts and enable approved replies.'
    );
  }

  const hasComposeScope = grant.scopes.includes(GMAIL_COMPOSE_SCOPE);
  if (draft.gmailDraftId && hasComposeScope) {
    const remoteDraft = await getGmailDraftAsync({
      accessToken,
      gmailDraftId: draft.gmailDraftId,
      fetchImpl: options.fetchImpl,
    });
    if (!remoteDraft || !isGmailDraftMatchingLocal(draft, remoteDraft)) {
      throw new AppError(
        'DRAFT_DIVERGED',
        'This Gmail draft was edited or deleted outside OrbitDesk. Reload the draft, review the latest changes, and confirm again before sending.'
      );
    }
  }

  // Durable pending marker BEFORE calling Gmail (fail-closed against duplicate sends!).
  const pendingDraft: ReplyDraft = {
    ...draft,
    status: 'pending',
    version: draft.version + 1,
    updatedAt: clock.iso(),
  };
  store.put('drafts', draft.id, pendingDraft, draft.version);
  await store.flush();

  try {
    const isReply = isReplyDraft(draft);
    const sent = await sendGmailReplyAsync({
      accessToken,
      to: draft.to,
      subject: draft.subject,
      body: draft.body,
      threadId: draft.threadId && draft.threadId !== 'new' ? draft.threadId : undefined,
      isReply,
      inReplyTo: draft.messageId || undefined,
      references: draft.references || undefined,
      fetchImpl: options.fetchImpl,
    });
    const completed: ReplyDraft = {
      ...pendingDraft,
      status: 'sent',
      version: pendingDraft.version + 1,
      updatedAt: clock.iso(),
    };
    store.put('drafts', draft.id, completed, pendingDraft.version);
    addActivity(store, clock, ids, {
      kind: 'draft.send',
      status: 'success',
      message: `Sent approved reply to ${draft.to.join(', ')} — "${draft.subject}" (v${draft.version}).`,
    });
    if (draft.gmailDraftId && hasComposeScope) {
      try {
        await deleteGmailDraftAsync({
          accessToken,
          gmailDraftId: draft.gmailDraftId,
          fetchImpl: options.fetchImpl,
        });
      } catch {
        // Best-effort cleanup after message is durably sent.
      }
    }
    return { draftId: draft.id, status: 'sent', messageId: sent.id, threadId: sent.threadId };
  } catch (err) {
    const unknown: ReplyDraft = {
      ...pendingDraft,
      status: 'unknown',
      version: pendingDraft.version + 1,
      updatedAt: clock.iso(),
    };
    store.put('drafts', draft.id, unknown, pendingDraft.version);
    addActivity(store, clock, ids, {
      kind: 'draft.send',
      status: 'unknown',
      message: `Send outcome unknown for "${draft.subject}". Automatic retry disabled.`,
    });
    if (err instanceof AppError && err.code === 'PROVIDER_RATE_LIMITED') {
      throw new AppError(
        'PROVIDER_RATE_LIMITED',
        'Gmail rate limit reached while sending. Check Sent Mail before retrying — automatic retry is disabled to prevent duplicates.',
        err.retryAfterSeconds
      );
    }
    if (err instanceof AppError && err.code === 'PROVIDER_UNAVAILABLE') {
      throw new AppError(
        'PROVIDER_UNAVAILABLE',
        'Gmail was temporarily unavailable while sending. Check Sent Mail before retrying — automatic retry is disabled to prevent duplicates.'
      );
    }
    throw err;
  }
}

export async function handleConfirmedDraftSendRoute(
  request: Request,
  env: EdgeEnv,
  options: EdgeWorkerOptions,
  ctx?: ExecutionContextLike
): Promise<Response> {
  const nowFn = options.now ?? Date.now;
  const clock = nowClock(nowFn);
  const ids = edgeIds();

  // Strictly browser-session cookie ONLY — Bearer MCP tokens are ALWAYS rejected!
  const cookieTenant = await authenticateSessionCookie(request, env, nowFn());
  if (!cookieTenant) {
    const hasBearer = /^bearer\s+/i.test(request.headers.get('authorization') || '');
    return jsonResp(
      {
        ok: false,
        error: {
          code: hasBearer ? 'MCP_TOKEN_FORBIDDEN' : 'UNAUTHENTICATED',
          message: hasBearer
            ? 'MCP/Bearer tokens cannot send email. Open the draft in your OrbitDesk browser session to review and send.'
            : 'Browser session required to send an approved reply.',
        },
      },
      hasBearer ? 403 : 401
    );
  }
  if (!isSameOriginPost(request, env)) {
    return jsonResp(
      { ok: false, error: { code: 'CSRF_BLOCKED', message: 'Cross-site draft send requests are blocked.' } },
      403
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonLimited(request);
  } catch (err) {
    return jsonResp(
      { ok: false, error: { code: 'INVALID_INPUT', message: err instanceof Error ? err.message : 'Invalid body' } },
      400
    );
  }

  const headerConfirmed = request.headers.get('x-orbitdesk-confirm') === 'send';
  const bodyConfirmed = body.confirm === true && body.instruction === 'send';
  if (!headerConfirmed && !bodyConfirmed) {
    return jsonResp(
      {
        ok: false,
        error: {
          code: 'CONFIRMATION_REQUIRED',
          message: 'Explicit human confirmation (X-OrbitDesk-Confirm: send or confirm:true + instruction:"send") is required.',
        },
      },
      400
    );
  }

  const store = await EdgeD1Store.loadKinds(
    env.DB,
    cookieTenant.tenantId,
    kindsForRpcCommand('draft.send')!,
    clock
  );
  const loadMs = store.metrics().loadMs;
  const appStart = performance.now();

  try {
    const draftIdForMemory = typeof body.id === 'string' ? body.id : '';
    const preSendDraft = draftIdForMemory ? store.get<ReplyDraft>('drafts', draftIdForMemory)?.data : undefined;
    const value = await executeConfirmedDraftSend(
      env,
      store,
      cookieTenant,
      { ...body, instruction: 'send' },
      clock,
      ids,
      options
    );
    const appMs = performance.now() - appStart;
    const flushMs = store.isDirty() ? (await store.flush()).flushMs : 0;
    const sendSettings = readSettingsFromStore(store);
    if (
      ctx?.waitUntil &&
      preSendDraft &&
      sendSettings.memoryEnabled !== false &&
      (preSendDraft.rephrased || preSendDraft.userContent.trim() !== preSendDraft.body.trim())
    ) {
      const accountLabel = store.get<ConnectionView>('edge_connections', preSendDraft.connectionId)?.data.label;
      const learnJob = (async () => {
        const freshStore = await EdgeD1Store.loadKinds(
          env.DB,
          cookieTenant.tenantId,
          [
            'settings',
            MEMORY_PROFILES_KIND,
            MEMORY_FACTS_KIND,
            MEMORY_META_KIND,
            'ai_usage_daily',
            'ai_usage_monthly',
            'ai_usage_weekly',
            'ai_usage_budget',
            'ai_usage_meta',
          ],
          clock
        );
        const tenantAiKeys = env.ORBITDESK_MASTER_KEY?.trim()
          ? await loadTenantAiKeyMap(createEdgeSecretVault(env, cookieTenant.tenantId, clock)).catch(() => ({}))
          : {};
        await extractAndPersistDraftStyleMemory({
          env,
          store: freshStore,
          tenant: cookieTenant,
          tenantAiKeys,
          clock,
          ids,
          options,
          connectionId: preSendDraft.connectionId,
          accountLabel,
          originalBody: preSendDraft.userContent,
          finalBody: preSendDraft.body,
        });
      })().catch(() => {});
      ctx.waitUntil(learnJob);
    }
    return jsonResp({ ok: true, value }, 200, {
      'server-timing': formatServerTiming(loadMs, appMs, flushMs),
    });
  } catch (err) {
    const appMs = performance.now() - appStart;
    const flushMs = store.isDirty() ? (await store.flush()).flushMs : 0;
    const status =
      err instanceof AppError && (err.code === 'VERSION_CONFLICT' || err.code === 'DRAFT_DIVERGED')
        ? 409
        : err instanceof AppError && err.code === 'INSUFFICIENT_SCOPE'
          ? 403
          : 400;
    return jsonResp(
      {
        ok: false,
        error: {
          code: err instanceof AppError ? err.code : 'INTERNAL_ERROR',
          message: scrubKey(err instanceof Error ? err.message : 'Send failed', env),
        },
      },
      status,
      { 'server-timing': formatServerTiming(loadMs, appMs, flushMs) }
    );
  }
}
