// WorkEnvoy v4.4.0 — Centralized authorization policy & hardened approval lifecycle.
// Enforces tenant isolation, selected account scope, least-privilege capabilities,
// immutable action snapshots with SHA-256 payload digests, server-side 15-min TTL,
// approver identity tracking, and single-use duplicate/replay execution guards.

import {
  AppError,
  type CalendarView,
  type Capability,
  type ConnectionView,
} from '../../shared/contracts.js';
import type { StoredPendingAgentAction } from '../agent/helpers.js';
import { sha256Hex } from '../d1-store.js';
import { ANDROID_CLIENT_ID, timingSafeEqual } from '../oauth21.js';
import type { TenantContext } from '../types.js';

export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const CONNECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export type ApprovalStatus =
  | 'proposed'
  | 'pending_approval'
  | 'approved'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'expired'
  | 'rejected';

export interface ApproverIdentity {
  tenantId: string;
  email: string;
  authSource: 'cookie' | 'bearer' | 'scheduled';
  decidedAt: string;
}

export interface ImmutableActionSnapshot {
  readonly tool: string;
  readonly title: string;
  readonly summary: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface HardenedPendingAgentAction extends StoredPendingAgentAction {
  lifecycleStatus?: ApprovalStatus;
  payloadDigest?: string;
  immutableSnapshot?: ImmutableActionSnapshot;
  expiresAt?: string;
  expiresAtMs?: number;
  approverIdentity?: ApproverIdentity;
  executionCount?: number;
  executedAt?: string;
  failureReason?: string;
}

export interface AuthorizationContext {
  tenant: TenantContext;
  authSource: 'cookie' | 'bearer' | 'scheduled';
  allowedConnectionIds?: ReadonlySet<string> | readonly string[];
  nowMs?: number;
  correlationId?: string;
}

export interface PolicyStoreLike {
  get<T = unknown>(kind: string, id: string): { id: string; data: T; version: number } | null;
  list<T = unknown>(kind: string): Array<{ id: string; data: T; version: number }>;
}

export const WRITE_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  'mail.send',
  'calendar.write',
  'docs.write',
  'sheets.write',
  'tasks.write',
]);

export const APPROVAL_TRANSITIONS: Readonly<Record<ApprovalStatus, readonly ApprovalStatus[]>> = {
  proposed: ['pending_approval', 'rejected', 'expired'],
  pending_approval: ['approved', 'rejected', 'expired'],
  approved: ['executing', 'expired', 'rejected'],
  executing: ['completed', 'failed'],
  completed: [],
  failed: [],
  expired: [],
  rejected: [],
};

const TERMINAL_APPROVAL_STATUSES: ReadonlySet<ApprovalStatus> = new Set<ApprovalStatus>([
  'completed',
  'failed',
  'expired',
  'rejected',
]);

function deepClone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/**
 * Deterministic canonical JSON serialization for SHA-256 payload digesting.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalizeJson(item))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter(k => obj[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(',')}}`;
}

export async function computeActionPayloadDigest(input: {
  tenantId: string;
  conversationId: string;
  tool: string;
  args: Record<string, unknown>;
}): Promise<string> {
  const canonical = canonicalizeJson({
    tenantId: input.tenantId,
    conversationId: input.conversationId,
    tool: input.tool,
    args: input.args,
  });
  return sha256Hex(canonical);
}

/**
 * Validates that a connection identifier is non-empty and free of traversal,
 * control characters, whitespace, or injection payloads.
 */
export function assertValidConnectionId(rawConnectionId: unknown): string {
  if (typeof rawConnectionId !== 'string') {
    throw new AppError('INVALID_CONNECTION_ID', 'Malformed connection identifier.');
  }
  const trimmed = rawConnectionId.trim();
  if (!trimmed) {
    throw new AppError('INVALID_INPUT', 'connectionId is required.');
  }
  if (
    trimmed !== rawConnectionId ||
    trimmed.includes('..') ||
    !CONNECTION_ID_PATTERN.test(trimmed)
  ) {
    throw new AppError('INVALID_CONNECTION_ID', `Malformed connection identifier "${trimmed.slice(0, 32)}".`);
  }
  return trimmed;
}

/**
 * Enforces tenant ownership and active status for a connection ID.
 */
export function authorizeTenantConnection(
  ctx: AuthorizationContext,
  store: Pick<PolicyStoreLike, 'get'>,
  rawConnectionId: unknown,
  opts?: {
    allowPaused?: boolean;
    allowDisconnected?: boolean;
    ownerTenantId?: string;
  }
): ConnectionView {
  const connectionId = assertValidConnectionId(rawConnectionId);
  if (opts?.ownerTenantId && opts.ownerTenantId !== ctx.tenant.tenantId) {
    throw new AppError('TENANT_FORBIDDEN', 'Cross-tenant connection access is forbidden.');
  }
  const row = store.get<ConnectionView & { tenantId?: string }>('edge_connections', connectionId);
  if (!row) {
    throw new AppError('NO_CONNECTION', 'Account connection not found for this tenant.');
  }
  if (row.data.tenantId && row.data.tenantId !== ctx.tenant.tenantId) {
    throw new AppError('TENANT_FORBIDDEN', 'Cross-tenant connection access is forbidden.');
  }
  if (!opts?.allowDisconnected && row.data.status === 'disconnected') {
    throw new AppError('ACCOUNT_SCOPE_FORBIDDEN', `Account "${connectionId}" is disconnected.`);
  }
  if (!opts?.allowPaused && row.data.paused) {
    throw new AppError('ACCOUNT_SCOPE_FORBIDDEN', `Account "${connectionId}" is paused.`);
  }
  return row.data;
}

function toAllowedSet(
  allowed?: ReadonlySet<string> | readonly string[]
): ReadonlySet<string> | null {
  if (!allowed) return null;
  if (allowed instanceof Set) return allowed;
  return new Set(allowed);
}

/**
 * Enforces that a requested account is explicitly selected/allowed in the active
 * conversation scope AND belongs to the active tenant in a non-paused, active state.
 */
export function authorizeSelectedAccount(
  ctx: AuthorizationContext,
  store: PolicyStoreLike,
  rawConnectionId: unknown,
  opts?: {
    allowEmailLookup?: boolean;
  }
): ConnectionView {
  if (typeof rawConnectionId !== 'string') {
    throw new AppError('INVALID_CONNECTION_ID', 'Malformed connection identifier.');
  }
  const rawTrimmed = rawConnectionId.trim();
  if (!rawTrimmed) {
    throw new AppError('INVALID_INPUT', 'connectionId is required.');
  }

  const allowedSet = toAllowedSet(ctx.allowedConnectionIds);
  let resolvedId = rawTrimmed;

  if (opts?.allowEmailLookup && rawTrimmed.includes('@')) {
    const lower = rawTrimmed.toLowerCase();
    const match = store
      .list<ConnectionView>('edge_connections')
      .map(r => r.data)
      .find(
        acc =>
          acc.email.trim().toLowerCase() === lower &&
          (!allowedSet || allowedSet.has(acc.id))
      );
    if (!match) {
      throw new AppError(
        'ACCOUNT_SCOPE_FORBIDDEN',
        `Account "${rawTrimmed}" is not allowed for this conversation.`
      );
    }
    resolvedId = match.id;
  } else {
    resolvedId = assertValidConnectionId(rawConnectionId);
  }

  if (allowedSet && !allowedSet.has(resolvedId)) {
    throw new AppError(
      'ACCOUNT_SCOPE_FORBIDDEN',
      `Account "${resolvedId}" is not allowed for this conversation.`
    );
  }

  return authorizeTenantConnection(ctx, store, resolvedId);
}

/**
 * Enforces least-privilege capability authorization and explicitly rejects write
 * operations on accounts that only hold read-only capabilities.
 */
export function authorizeCapability(
  subject: { capabilities: readonly Capability[]; id?: string; connectionId?: string },
  required: Capability | readonly Capability[],
  opts?: {
    mode?: 'all' | 'any';
    writeOperation?: boolean;
    errorCode?: 'CAPABILITY_REQUIRED' | 'INSUFFICIENT_SCOPE';
  }
): void {
  const reqList: readonly Capability[] = Array.isArray(required) ? required : [required];
  if (reqList.length === 0) return;

  const held = new Set<Capability>(subject.capabilities ?? []);
  const mode = opts?.mode ?? 'all';
  const satisfied =
    mode === 'any'
      ? reqList.some(cap => held.has(cap))
      : reqList.every(cap => held.has(cap));

  const involvesWrite =
    opts?.writeOperation === true || reqList.some(cap => WRITE_CAPABILITIES.has(cap));

  if (!satisfied) {
    const code = opts?.errorCode ?? 'CAPABILITY_REQUIRED';
    const missing = reqList.filter(cap => !held.has(cap)).join(', ');
    const message = involvesWrite
      ? `Write operation denied for read-only account: missing required capability (${missing}).`
      : `Account is missing required capability (${missing}).`;
    throw new AppError(code, message);
  }

  if (opts?.writeOperation === true && !reqList.some(cap => WRITE_CAPABILITIES.has(cap))) {
    const hasAnyWrite = [...held].some(cap => WRITE_CAPABILITIES.has(cap));
    if (!hasAnyWrite) {
      throw new AppError(
        opts?.errorCode ?? 'CAPABILITY_REQUIRED',
        'Write operation denied for read-only account.'
      );
    }
  }
}

/**
 * Enforces first-party human session boundary (browser cookie or first-party Android PKCE).
 */
export function authorizeHumanWriteSession(
  ctx: AuthorizationContext,
  actionName: string
): void {
  const isFirstPartyHuman =
    ctx.authSource === 'cookie' ||
    (ctx.authSource === 'bearer' && ctx.tenant.clientId === ANDROID_CLIENT_ID);
  if (!isFirstPartyHuman) {
    throw new AppError(
      'FORBIDDEN',
      actionName === 'draft.send'
        ? 'Email sending requires an authenticated browser session or the first-party WorkEnvoy Android app with explicit confirmation.'
        : `${actionName} requires an authenticated browser session or the first-party WorkEnvoy Android app.`
    );
  }
}

/**
 * Verifies that the target calendar exists in the verified cache and is explicitly writable.
 */
export function authorizeWritableCalendar(
  store: Pick<PolicyStoreLike, 'list'>,
  connectionId: string,
  calendarId: string,
  errorCode: 'CALENDAR_UNWRITABLE' | 'CALENDAR_NOT_WRITABLE' = 'CALENDAR_UNWRITABLE'
): CalendarView {
  const storedCal = store
    .list<CalendarView>('calendars')
    .map(r => r.data)
    .find(c => c.connectionId === connectionId && c.id === calendarId);
  if (!storedCal) {
    throw new AppError(
      errorCode,
      errorCode === 'CALENDAR_NOT_WRITABLE'
        ? 'Only explicitly writable calendars can receive events.'
        : 'Calendar permissions not verified yet. Run Sync first to verify writable calendars.'
    );
  }
  if (!storedCal.writable || !['owner', 'writer'].includes(storedCal.accessRole)) {
    throw new AppError(
      errorCode,
      errorCode === 'CALENDAR_NOT_WRITABLE'
        ? 'Only explicitly writable calendars can receive events.'
        : 'Refused write to read-only or unverified calendar.'
    );
  }
  return storedCal;
}

/**
 * Infers the rich ApprovalStatus from a stored record (supporting legacy records seamlessly).
 */
export function resolveApprovalStatus(record: HardenedPendingAgentAction): ApprovalStatus {
  if (record.lifecycleStatus) return record.lifecycleStatus;
  switch (record.status) {
    case 'pending':
      return 'pending_approval';
    case 'executed':
      return 'completed';
    case 'dismissed':
      return 'rejected';
    case 'failed':
      return 'failed';
    default:
      return 'pending_approval';
  }
}

export function mapApprovalToLegacyStatus(
  status: ApprovalStatus
): StoredPendingAgentAction['status'] {
  switch (status) {
    case 'completed':
      return 'executed';
    case 'rejected':
    case 'expired':
      return 'dismissed';
    case 'failed':
      return 'failed';
    case 'proposed':
    case 'pending_approval':
    case 'approved':
    case 'executing':
    default:
      return 'pending';
  }
}

export function canTransitionApproval(from: ApprovalStatus, to: ApprovalStatus): boolean {
  return APPROVAL_TRANSITIONS[from].includes(to);
}

/**
 * Creates a hardened pending approval record with an immutable snapshot,
 * canonical SHA-256 payload digest, and server-side expiration window.
 */
export async function createApprovalRecord(params: {
  id: string;
  ctx: AuthorizationContext;
  conversationId: string;
  tool: string;
  title: string;
  summary: string;
  args: Record<string, unknown>;
  nowMs: number;
  ttlMs?: number;
  allowCalendarWriteRequested?: boolean;
}): Promise<HardenedPendingAgentAction> {
  const ttlMs =
    typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0
      ? params.ttlMs
      : DEFAULT_APPROVAL_TTL_MS;
  const argsCopy = deepClone(params.args);
  const snapshotArgs = deepClone(params.args);
  const payloadDigest = await computeActionPayloadDigest({
    tenantId: params.ctx.tenant.tenantId,
    conversationId: params.conversationId,
    tool: params.tool,
    args: snapshotArgs,
  });
  const createdAt = new Date(params.nowMs).toISOString();
  const expiresAtMs = params.nowMs + ttlMs;
  const expiresAt = new Date(expiresAtMs).toISOString();
  const immutableSnapshot: ImmutableActionSnapshot = deepFreeze({
    tool: params.tool,
    title: params.title,
    summary: params.summary,
    args: snapshotArgs,
  });

  return {
    id: params.id,
    tenantId: params.ctx.tenant.tenantId,
    conversationId: params.conversationId,
    tool: params.tool,
    title: params.title,
    summary: params.summary,
    args: argsCopy,
    status: 'pending',
    lifecycleStatus: 'pending_approval',
    payloadDigest,
    immutableSnapshot,
    expiresAt,
    expiresAtMs,
    executionCount: 0,
    ...(params.allowCalendarWriteRequested ? { allowCalendarWriteRequested: true } : {}),
    createdAt,
    updatedAt: createdAt,
  };
}

/**
 * Transitions an approval record strictly through the valid ApprovalStatus state machine.
 */
export function transitionApprovalStatus(
  record: HardenedPendingAgentAction,
  next: ApprovalStatus,
  meta?: {
    nowMs?: number;
    approver?: ApproverIdentity;
    resultSummary?: string;
    failureReason?: string;
  }
): HardenedPendingAgentAction {
  const current = resolveApprovalStatus(record);
  if (TERMINAL_APPROVAL_STATUSES.has(current)) {
    throw new AppError(
      current === 'expired' ? 'APPROVAL_EXPIRED' : 'ACTION_ALREADY_RESOLVED',
      `This action was already ${record.status} (${current}).`
    );
  }
  if (next === 'executing' && (record.executionCount ?? 0) > 0) {
    throw new AppError(
      'ACTION_ALREADY_RESOLVED',
      'Duplicate or replayed execution of an approval record is forbidden.'
    );
  }
  if (!canTransitionApproval(current, next)) {
    throw new AppError(
      'INVALID_APPROVAL_TRANSITION',
      `Invalid approval transition from "${current}" to "${next}".`
    );
  }

  const nowMs = meta?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nextExecutionCount =
    next === 'executing' ? (record.executionCount ?? 0) + 1 : record.executionCount ?? 0;

  return {
    ...record,
    status: mapApprovalToLegacyStatus(next),
    lifecycleStatus: next,
    executionCount: nextExecutionCount,
    updatedAt: nowIso,
    ...(meta?.approver ? { approverIdentity: meta.approver } : {}),
    ...(meta?.resultSummary !== undefined ? { resultSummary: meta.resultSummary } : {}),
    ...(meta?.failureReason !== undefined ? { failureReason: meta.failureReason } : {}),
    ...(next === 'completed' ? { executedAt: nowIso } : {}),
  };
}

/**
 * Checks whether an approval record has expired server-side relative to `nowMs`.
 */
export function isApprovalExpired(record: HardenedPendingAgentAction, nowMs: number): boolean {
  if (resolveApprovalStatus(record) === 'expired') return true;
  if (typeof record.expiresAtMs === 'number' && Number.isFinite(record.expiresAtMs)) {
    return nowMs > record.expiresAtMs;
  }
  if (typeof record.expiresAt === 'string' && record.expiresAt) {
    const parsed = Date.parse(record.expiresAt);
    if (Number.isFinite(parsed)) {
      return nowMs > parsed;
    }
  }
  return false;
}

/**
 * Verifies tenant ownership, single-use status, server-side expiration, and
 * SHA-256 immutable payload digest before an approval can execute.
 */
export async function verifyApprovalForExecution(
  ctx: AuthorizationContext,
  record: HardenedPendingAgentAction,
  opts?: {
    expectedArgs?: Record<string, unknown>;
    expectedDigest?: string;
    nowMs?: number;
  }
): Promise<void> {
  if (record.tenantId !== ctx.tenant.tenantId) {
    throw new AppError('TENANT_FORBIDDEN', 'Cross-tenant approval execution is forbidden.');
  }

  const currentStatus = resolveApprovalStatus(record);
  if (currentStatus === 'expired') {
    throw new AppError(
      'APPROVAL_EXPIRED',
      'This approval request has expired. Request a new action to proceed.'
    );
  }
  if (
    currentStatus !== 'pending_approval' ||
    record.status !== 'pending' ||
    (record.executionCount ?? 0) > 0
  ) {
    throw new AppError(
      'ACTION_ALREADY_RESOLVED',
      `This action was already ${record.status}.`
    );
  }

  const nowMs = opts?.nowMs ?? ctx.nowMs ?? Date.now();
  if (isApprovalExpired(record, nowMs)) {
    throw new AppError(
      'APPROVAL_EXPIRED',
      'This approval request has expired (15-minute window elapsed). Request a new action to proceed.'
    );
  }

  if (record.payloadDigest) {
    if (record.immutableSnapshot && record.immutableSnapshot.tool !== record.tool) {
      throw new AppError(
        'APPROVAL_TAMPERED',
        'Action tool does not match its immutable approval snapshot.'
      );
    }

    const argsDigest = await computeActionPayloadDigest({
      tenantId: record.tenantId,
      conversationId: record.conversationId,
      tool: record.tool,
      args: record.args ?? {},
    });
    if (!timingSafeEqual(argsDigest.toLowerCase(), record.payloadDigest.toLowerCase())) {
      throw new AppError(
        'APPROVAL_TAMPERED',
        'Action payload integrity check failed; stored arguments were tampered with.'
      );
    }

    if (record.immutableSnapshot) {
      const snapDigest = await computeActionPayloadDigest({
        tenantId: record.tenantId,
        conversationId: record.conversationId,
        tool: record.immutableSnapshot.tool,
        args: { ...record.immutableSnapshot.args },
      });
      if (!timingSafeEqual(snapDigest.toLowerCase(), record.payloadDigest.toLowerCase())) {
        throw new AppError(
          'APPROVAL_TAMPERED',
          'Immutable action snapshot digest verification failed.'
        );
      }
    }

    if (opts?.expectedArgs) {
      const expectedArgsDigest = await computeActionPayloadDigest({
        tenantId: record.tenantId,
        conversationId: record.conversationId,
        tool: record.tool,
        args: opts.expectedArgs,
      });
      if (!timingSafeEqual(expectedArgsDigest.toLowerCase(), record.payloadDigest.toLowerCase())) {
        throw new AppError(
          'APPROVAL_TAMPERED',
          'Submitted action arguments do not match the approved snapshot.'
        );
      }
    }

    if (opts?.expectedDigest) {
      if (
        !timingSafeEqual(
          opts.expectedDigest.trim().toLowerCase(),
          record.payloadDigest.toLowerCase()
        )
      ) {
        throw new AppError(
          'APPROVAL_TAMPERED',
          'Submitted payload digest does not match the approved snapshot.'
        );
      }
    }
  }
}
